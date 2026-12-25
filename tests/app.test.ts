// @vitest-environment happy-dom

import { readFileSync } from "node:fs";

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as tauriGui from "../src/lib/tauri-gui.js";
import * as updater from "../src/lib/updater.js";
import { mountApp } from "../src/main.js";
import { initializeLanguage, languageStorageKey } from "../src/lib/i18n.js";
import type { AppController } from "../src/lib/controller.js";
import type {
  AppApi,
  SearchProvider,
  ImageCandidate,
  ListState,
  PairProposal,
  Preference,
  ReportFormat,
} from "../src/lib/types.js";

const catalog = {
  openaiCatalogId: "catalog-id",
  openaiModels: ["replacement-model", "saved-model"],
  openaiModel: "saved-model",
};

const openAiSettings = {
  verifiedProviders: [] as SearchProvider[],
  openaiConfigured: false,
  openaiModel: "",
  openaiModels: [] as string[],
  openaiCatalogId: null,
  openaiAuthMode: "api" as const,
  chatgptConnected: false,
  chatgptSharing: false,
  chatgptAccount: null,
  chatgptProfiles: [],
  chatgptActiveProfile: null,
};

function setup(
  assetUrl: (path: string, protocol?: string) => string = (path) => `asset://${path}`,
) {
  const first = {
    id: 10,
    listId: 1,
    name: "りんご",
    image: null,
    rating: { mu: 25, sigma: 8 },
    comparisonCount: 0,
    tagIds: [],
  };
  const second = { ...first, id: 11, name: "みかん", tagIds: [] };
  const state: ListState = {
    id: 1,
    name: "好きな果物",
    revision: 5,
    comparisonWindow: [1, 1],
    items: [first, second],
    tags: [],
    comparisonCount: 0,
    convergence: {
      converged: false,
      maxSigma: 8,
      maxRankSpan: 0,
      observedAnswers: 0,
      requiredAnswers: 20,
    },
  };
  // The selected presentation deliberately reverses registration order.
  const pair: PairProposal = { listId: 1, revision: 5, a: second, b: first };
  const settings = {
    ...openAiSettings,
    braveConfigured: false,
    defaultProvider: "brave" as const,
  };
  const nextPair = vi.fn<AppApi["nextPair"]>().mockResolvedValue(pair);
  let comparisonCount = state.comparisonCount;
  const api = {
    listSummaries: vi
      .fn<AppApi["listSummaries"]>()
      .mockResolvedValue([
        { id: 1, name: state.name, itemCount: 2, comparisonCount: 0, converged: false },
      ]),
    getList: vi.fn<AppApi["getList"]>().mockResolvedValue(state),
    createList: vi.fn<AppApi["createList"]>().mockResolvedValue(state),
    duplicateList: vi.fn<AppApi["duplicateList"]>().mockResolvedValue(state),
    exportList: vi.fn<AppApi["exportList"]>().mockResolvedValue(true),
    reportImages: vi.fn<AppApi["reportImages"]>().mockResolvedValue({}),
    saveReport: vi.fn<AppApi["saveReport"]>().mockResolvedValue(true),
    importList: vi.fn<AppApi["importList"]>().mockResolvedValue(state),
    renameList: vi.fn<AppApi["renameList"]>().mockResolvedValue(state),
    deleteList: vi.fn<AppApi["deleteList"]>().mockResolvedValue(undefined),
    addItems: vi.fn<AppApi["addItems"]>().mockResolvedValue(state),
    renameItem: vi.fn<AppApi["renameItem"]>().mockResolvedValue(state),
    deleteItem: vi.fn<AppApi["deleteItem"]>().mockResolvedValue(state),
    createTag: vi.fn<AppApi["createTag"]>().mockResolvedValue(state),
    renameTag: vi.fn<AppApi["renameTag"]>().mockResolvedValue(state),
    deleteTag: vi.fn<AppApi["deleteTag"]>().mockResolvedValue(state),
    setItemTag: vi.fn<AppApi["setItemTag"]>().mockResolvedValue(state),
    resumeList: vi.fn<AppApi["resumeList"]>().mockResolvedValue(state),
    resetComparisons: vi.fn<AppApi["resetComparisons"]>().mockResolvedValue(state),
    nextPair,
    answer: vi.fn<AppApi["answer"]>().mockImplementation(async () => {
      comparisonCount += 1;
      const revision = state.revision + comparisonCount;
      nextPair.mockResolvedValue({ ...pair, revision });
      return { ...state, revision, comparisonCount };
    }),
    undoAnswer: vi.fn<AppApi["undoAnswer"]>().mockResolvedValue(state),
    searchSettings: vi.fn<AppApi["searchSettings"]>().mockResolvedValue(settings),
    testSearchConnection: vi.fn<AppApi["testSearchConnection"]>().mockResolvedValue(undefined),
    setApiKey: vi.fn<AppApi["setApiKey"]>().mockResolvedValue(undefined),
    saveOpenAiSettings: vi
      .fn<AppApi["saveOpenAiSettings"]>()
      .mockImplementation(async (model, mode) => [model ?? "", mode]),
    openAiModels: vi.fn<AppApi["openAiModels"]>().mockResolvedValue([]),
    connectChatGpt: vi.fn<AppApi["connectChatGpt"]>().mockResolvedValue(undefined),
    selectChatGptProfile: vi.fn<AppApi["selectChatGptProfile"]>().mockResolvedValue(undefined),
    disconnectChatGpt: vi.fn<AppApi["disconnectChatGpt"]>().mockResolvedValue(undefined),
    openChatGptUsage: vi.fn<AppApi["openChatGptUsage"]>().mockResolvedValue(undefined),
    searchImages: vi.fn<AppApi["searchImages"]>().mockResolvedValue([]),
    autoRegisterImage: vi.fn<AppApi["autoRegisterImage"]>().mockResolvedValue("skipped"),
    setLocalImage: vi.fn<AppApi["setLocalImage"]>().mockResolvedValue(state),
    setRemoteImage: vi.fn<AppApi["setRemoteImage"]>().mockResolvedValue(state),
    removeImage: vi.fn<AppApi["removeImage"]>().mockResolvedValue(state),
  } satisfies AppApi;
  const root = document.createElement("div");
  document.body.append(root);
  // Each app owns a window-level Escape handler, including in happy-dom.
  const mount = vi.spyOn(tauriGui, "mountGui");
  const controller = mountApp(root, api, assetUrl);
  const gui = mount.mock.results[0]!.value;
  mount.mockRestore();
  onTestFinished(() => gui.dispose());
  return { root, controller, api, state, pair };
}

function selectReportFormat(root: HTMLElement, format: ReportFormat): void {
  const select = root.querySelector<HTMLSelectElement>("#report-format");
  if (!select) throw new Error("Missing report format select");
  select.value = format;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function savedReportDocument(api: ReturnType<typeof setup>["api"], index = 0): Document {
  const call = api.saveReport.mock.calls[index];
  if (!call) throw new Error("No report was saved");
  expect(call[0]).toBe("html");
  expect(call[1]).toBeInstanceOf(Uint8Array);
  const html = new TextDecoder().decode(call[1]);
  return new DOMParser().parseFromString(html, "text/html");
}

function button(root: HTMLElement, selector: string): HTMLButtonElement {
  const element = root.querySelector(selector);
  if (!(element instanceof HTMLButtonElement)) throw new Error(`Missing button: ${selector}`);
  return element;
}

const listRow = '[data-action="select-list"][data-id="1"]';

function promptDialog(kind: "confirm" | "notice" = "confirm"): HTMLDialogElement {
  const dialogs = document.querySelectorAll<HTMLDialogElement>(`dialog.gui-${kind}[open]`);
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]!.querySelector(".gui-close")).toBeNull();
  return dialogs[0]!;
}

// happy-dom opens dialogs without applying the button's autofocus property
// or restoring focus when they close. Reproduce those native steps.
beforeEach(() => {
  const { showModal } = HTMLDialogElement.prototype;
  const show = vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    const opener = document.activeElement;
    showModal.call(this);
    const initial = [...this.querySelectorAll("button")].find((b) => b.autofocus);
    if (!initial) return;
    initial.focus();
    if (opener instanceof HTMLElement)
      this.addEventListener("close", () => opener.focus(), { once: true });
  });
  return () => show.mockRestore();
});

async function escapePrompt(dialog: HTMLDialogElement): Promise<void> {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const background = vi.fn();
  document.addEventListener("keydown", background);
  button(dialog, ".gui-actions button:first-child").dispatchEvent(event);
  document.removeEventListener("keydown", background);
  document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
  expect(event.defaultPrevented).toBe(true);
  expect(background).not.toHaveBeenCalled();
  expect(dialog.open).toBe(false);
  await Promise.resolve();
}

function openListActions(root: HTMLElement, row = listRow): void {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  button(root, row).querySelector(".list-name")!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

function withLocalImage(state: ListState): ListState {
  return {
    ...state,
    items: state.items.map((item, index) =>
      index === 0 ? { ...item, image: { path: "/images/picked.png", sourceUrl: null } } : item,
    ),
  };
}

async function settle(controller: AppController): Promise<void> {
  await vi.waitFor(() => expect(controller.state.busy).toBe(false));
}

async function click(
  root: HTMLElement,
  controller: AppController,
  selector: string,
): Promise<void> {
  button(root, selector).click();
  await settle(controller);
}

afterEach(() => {
  localStorage.clear();
  initializeLanguage();
  document.body.replaceChildren();
});

describe("desktop app interaction", () => {
  it("shows the running version only in settings, even when the update check fails", async () => {
    vi.stubGlobal("isTauri", true);
    let version = "7.8.9-rc.1+build.2";
    mockIPC((command) => {
      if (command === "plugin:app|version") return version;
      if (command === "check_update") throw new Error("offline");
    });
    try {
      const { root, controller } = setup();
      await controller.initialize();
      expect(root.textContent).not.toContain(version);
      await click(root, controller, '[data-view="settings"]');
      const footer = root.querySelector(".gui-version");
      await vi.waitFor(() =>
        expect(footer?.querySelector("button")?.textContent).toBe(`v${version}`),
      );
      expect(footer?.querySelector("button")?.getAttribute("aria-label")).toContain(version);
      const language = root.querySelector<HTMLSelectElement>("#app-language")!;
      language.value = "en";
      language.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() =>
        expect(root.querySelector(".gui-version button")?.textContent).toBe(`v${version}`),
      );
      root.remove();

      version = "7.8.9";
      const restarted = setup();
      await restarted.controller.initialize();
      await click(restarted.root, restarted.controller, '[data-view="settings"]');
      await vi.waitFor(() =>
        expect(restarted.root.querySelector(".gui-version button")?.textContent).toBe("v7.8.9"),
      );
    } finally {
      clearMocks();
      vi.unstubAllGlobals();
    }
  });

  it("defers updates only while work, unsaved input, menus or dialogs are active", async () => {
    const states: boolean[] = [];
    const start = vi.spyOn(updater, "startUpdater").mockImplementation((busy) => {
      states.push(busy());
      return () => states.push(busy());
    });
    vi.stubGlobal("isTauri", true);
    try {
      const { root, controller, api, state } = setup();
      let finishLoading!: () => void;
      api.listSummaries.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLoading = () =>
              resolve([
                {
                  id: state.id,
                  name: state.name,
                  itemCount: state.items.length,
                  comparisonCount: 0,
                  converged: false,
                },
              ]);
          }),
      );
      const ready = controller.initialize();
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(states.at(-1)).toBe(true);
      finishLoading();
      await ready;
      expect(states.at(-1)).toBe(false);
      const input = root.querySelector<HTMLTextAreaElement>("#item-names")!;
      input.value = "未登録の項目";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(states.at(-1)).toBe(true);
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(states.at(-1)).toBe(false);
      await controller.openModal({ kind: "create-list" });
      expect(states.at(-1)).toBe(true);
      controller.closeModal();
      expect(states.at(-1)).toBe(false);
      openListActions(root);
      expect(states.at(-1)).toBe(true);
      root.click();
      await Promise.resolve();
      expect(states.at(-1)).toBe(false);

      // A list deleted in another window closes the bulk dialog during its final refresh.
      api.searchSettings.mockResolvedValueOnce({
        ...openAiSettings,
        braveConfigured: true,
        verifiedProviders: ["brave"],
        defaultProvider: "brave",
      });
      await controller.navigate("settings");
      await controller.navigate("items");
      controller.openBulkImages();
      api.getList.mockRejectedValueOnce(new Error("リストが見つかりません。"));
      api.listSummaries.mockResolvedValueOnce([]);
      await controller.runBulkImages();
      expect(controller.state.active).toBeNull();
      expect(states.at(-1)).toBe(false);
      expect(start).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      start.mockRestore();
    }
  });

  it.each([
    { result: null, title: "最新版を使用しています" },
    { result: new Error("offline"), title: "バージョンを確認できませんでした" },
    {
      result: { rid: 7, currentVersion: "1.0.0", version: "1.0.1", skipped: true },
      title: "新しいバージョンがあります",
    },
  ])("shows $title once after list actions and confirmation", async ({ result, title }) => {
    vi.stubGlobal("isTauri", true);
    onTestFinished(() => {
      clearMocks();
      vi.unstubAllGlobals();
    });
    let respond!: () => void;
    const pending = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const check = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        await pending;
        if (result instanceof Error) throw result;
        return result;
      });
    mockIPC((command) => {
      if (command === "plugin:app|version") return "1.0.0";
      if (command === "check_update") return check();
    });
    const { root, controller } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="settings"]');
    button(root, ".gui-version button").click();
    await click(root, controller, ".gui-settings .gui-close");
    openListActions(root);
    respond();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(button(root, "#list-actions button"));
    expect(document.querySelector("dialog[open]")).toBeNull();

    await click(root, controller, '[data-action="delete-list"]');
    const confirmation = promptDialog();
    expect(document.activeElement).toBe(button(confirmation, ".gui-actions button"));
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
    await escapePrompt(confirmation);
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(dialog.querySelector("h2")?.textContent).toBe(title);
    button(dialog, "footer button").click();
    await controller.navigate("items");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("opens list actions in order on right click and dismisses them on outside click or focus change", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    const trigger = button(root, listRow);
    const menu = root.querySelector<HTMLElement>("#list-actions");
    expect(trigger.getAttribute("aria-controls")).toBe("list-actions");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(menu?.hidden).toBe(true);
    expect(root.querySelector('[data-action="list-actions"]')).toBeNull();
    expect(root.querySelector('.page-header [data-view="settings"]')).not.toBeNull();
    openListActions(root);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(menu?.hidden).toBe(false);
    expect([...menu!.querySelectorAll("button")].map((entry) => entry.dataset.action)).toEqual([
      "export-list",
      "duplicate-list",
      "rename-list",
      "reset-comparisons",
      "delete-list",
    ]);
    root.click();
    expect(menu?.hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    openListActions(root);
    const tab = button(root, '.tabs [data-view="ranking"]');
    tab.focus();
    expect(menu?.hidden).toBe(true);
    expect(document.activeElement).toBe(tab);
  });

  it("keeps list actions clickable when WebKit focuses the app during a mouse press", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    openListActions(root);
    expect(document.activeElement).toBe(button(root, '[data-action="export-list"]'));
    root.focus();
    expect(root.querySelector<HTMLElement>("#list-actions")?.hidden).toBe(false);
    await click(root, controller, '[data-action="rename-list"]');
    expect(controller.state.modal?.kind).toBe("rename-list");
  });

  it("suspends comparison shortcuts until Escape dismisses list actions and restores focus", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    const trigger = button(root, listRow);
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }),
    );
    const item = button(root, '[data-action="export-list"]');
    expect(document.activeElement).toBe(item);
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(button(root, '[data-action="delete-list"]'));
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    expect(api.answer).not.toHaveBeenCalled();
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector<HTMLElement>("#list-actions")?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    await settle(controller);
    expect(api.answer).toHaveBeenCalledOnce();
  });

  async function menuForOtherList() {
    const { root, controller, api, state } = setup();
    const other = {
      id: 2,
      name: "<別のリスト>",
      itemCount: 2,
      comparisonCount: 7,
      converged: false,
    };
    const first = { id: 1, name: state.name, itemCount: 2, comparisonCount: 0, converged: false };
    api.listSummaries.mockResolvedValue([first, other]);
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    const pair = controller.state.pair;
    controller.state.drafts.items = "入力途中";
    const row = '[data-action="select-list"][data-id="2"]';
    openListActions(root);
    openListActions(root, row);
    expect(button(root, listRow).getAttribute("aria-expanded")).toBe("false");
    expect(button(root, row).getAttribute("aria-expanded")).toBe("true");
    expect(controller.state.active).toBe(state);
    function expectUnchangedComparison() {
      expect(controller.state.active).toBe(state);
      expect(controller.state.view).toBe("compare");
      expect(controller.state.pair).toBe(pair);
      expect(controller.state.drafts.items).toBe("入力途中");
      expect(controller.state.modal).toBeNull();
    }
    return { root, controller, api, state, first, other, row, expectUnchangedComparison };
  }

  it("duplicates the right-clicked list and opens the copy", async () => {
    const { root, controller, api, state, first, other } = await menuForOtherList();
    const copy = { ...state, id: 3, name: "複製" };
    api.duplicateList.mockResolvedValueOnce(copy);
    api.listSummaries.mockResolvedValueOnce([first, other, { ...first, id: 3, name: copy.name }]);
    await click(root, controller, '[data-action="duplicate-list"]');
    expect(api.duplicateList).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(controller.state.active).toBe(copy);
  });

  it("exports the right-clicked list without changing the open list", async () => {
    const { root, controller, api, other, expectUnchangedComparison } = await menuForOtherList();
    await click(root, controller, '[data-action="export-list"]');
    expect(root.querySelector("dialog")?.textContent).toContain(other.name);
    await click(root, controller, '[data-action="confirm-export"]');
    expect(api.exportList).toHaveBeenCalledExactlyOnceWith(other.id, false);
    expectUnchangedComparison();
  });

  it("edits the right-clicked name even when the new value matches the open list's name", async () => {
    const { root, controller, api, state, other, row, expectUnchangedComparison } =
      await menuForOtherList();
    await click(root, controller, '[data-action="rename-list"]');
    expect(root.querySelector<HTMLInputElement>("#name-input")?.value).toBe(other.name);
    controller.state.drafts.name = state.name;
    api.renameList.mockResolvedValueOnce({ ...state, id: other.id });
    await click(root, controller, '[data-form="save-name"] button[type="submit"]');
    expect(api.renameList).toHaveBeenCalledExactlyOnceWith(other.id, state.name);
    expect(button(root, row).textContent).toContain(state.name);
    expectUnchangedComparison();
  });

  it("resets only the right-clicked list", async () => {
    const { root, controller, api, state, other, row, expectUnchangedComparison } =
      await menuForOtherList();
    await click(root, controller, '[data-action="reset-comparisons"]');
    expect(promptDialog().textContent).toContain(other.name);
    api.resetComparisons.mockResolvedValueOnce({ ...state, id: other.id, name: other.name });
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.resetComparisons).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(button(root, row).textContent).toContain("0 回比較");
    expectUnchangedComparison();
  });

  it.each([
    {
      lang: "ja",
      system: "en-US",
      title: "リストを削除しますか？",
      warning: "項目と比較履歴も削除",
      cancel: "いいえ",
      confirm: "はい",
    },
    {
      lang: "en",
      system: "ja-JP",
      title: "Delete this list?",
      warning: "items and comparison history",
      cancel: "No",
      confirm: "Yes",
    },
  ])("confirms deletion of the right-clicked list in $lang", async (locale) => {
    loadStyles();
    const languages = vi.spyOn(navigator, "languages", "get").mockReturnValue([locale.system]);
    onTestFinished(() => languages.mockRestore());
    localStorage.setItem(languageStorageKey, locale.lang);
    const { root, controller, api, first, other, row, expectUnchangedComparison } =
      await menuForOtherList();
    const opener = '[data-action="delete-list"]';
    await click(root, controller, opener);
    for (const dismissal of ["cancel", "Escape"]) {
      const dialog = promptDialog();
      const cancel = button(dialog, ".gui-actions button:first-child");
      expect(getComputedStyle(dialog.querySelector(".gui-actions")!).justifyContent).toBe(
        "space-between",
      );
      expect(cancel.className.trim()).toBe("gui-button");
      expect(cancel.textContent).toBe(locale.cancel);
      expect(document.activeElement).toBe(cancel);
      expect(dialog.getAttribute("aria-label")).toBe(locale.title);
      expect(dialog.textContent).toContain(other.name);
      expect(dialog.textContent).not.toContain(first.name);
      expect(dialog.textContent).toContain(locale.warning);
      if (dismissal === "cancel")
        await click(dialog, controller, ".gui-actions button:first-child");
      else await escapePrompt(dialog);
      expect(api.deleteList).not.toHaveBeenCalled();
      expect(controller.state.lists).toEqual([first, other]);
      expect(document.activeElement).toBe(button(root, row));
      expectUnchangedComparison();
      openListActions(root, row);
      await click(root, controller, opener);
    }
    expect(button(promptDialog(), ".gui-actions .gui-danger:last-child").textContent).toBe(
      locale.confirm,
    );
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.deleteList).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(controller.state.lists).toEqual([first]);
    expectUnchangedComparison();
  });

  it("keeps destructive actions opt-in after switching to English and treats the item name as text", async () => {
    const { root, controller, api, state } = setup();
    state.items[0]!.name = "<img src=x onerror=alert(1)>";
    await controller.initialize();
    await click(root, controller, '[data-view="settings"]');
    const language = root.querySelector<HTMLSelectElement>("#app-language")!;
    language.value = "en";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await click(root, controller, ".gui-settings .gui-close");
    await click(root, controller, '[data-action="delete-item"][data-id="10"]');
    const dialog = promptDialog();
    expect(dialog.textContent).toContain(state.items[0]!.name);
    expect(dialog.querySelector("img")).toBeNull();
    expect(button(dialog, ".gui-actions button:first-child").textContent).toBe("Cancel");
    expect(button(dialog, ".gui-danger").textContent).toBe("Delete");
    await escapePrompt(dialog);
    expect(api.deleteItem).not.toHaveBeenCalled();
    expect(controller.state.modal).toBeNull();
    openListActions(root);
    await click(root, controller, '[data-action="delete-list"]');
    expect(promptDialog().getAttribute("aria-label")).toBe("Delete this list?");
    expect([...promptDialog().querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "No",
      "Yes",
    ]);
  });

  it.each(["OK", "Escape"])("dismisses only the bulk result with %s", async (dismissal) => {
    loadStyles();
    const { root, controller, api } = setup();
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    controller.setItemFilters("りん", true);
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="start-bulk-images"]');
    const dialog = promptDialog("notice");
    expect(dialog.querySelectorAll("button")).toHaveLength(1);
    expect(dialog.textContent).toContain("2 / 2");
    const ok = button(dialog, ".gui-actions button");
    expect(ok.textContent).toBe("OK");
    expect(document.activeElement).toBe(ok);
    expect(ok.className.trim()).toBe("gui-button");
    expect(getComputedStyle(ok.parentElement!).justifyContent).toBe("center");
    if (dismissal === "OK") await click(dialog, controller, ".gui-actions button:first-child");
    else await escapePrompt(dialog);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.view).toBe("items");
    expect(controller.state.itemNameQuery).toBe("りん");
    expect(controller.state.itemsMissingImagesOnly).toBe(true);
    expect(document.activeElement).toBe(button(root, '[data-action="bulk-images"]'));
    expect(api.autoRegisterImage).toHaveBeenCalledTimes(2);
  });

  it("closes a stale confirmation when another window already deleted the right-clicked list", async () => {
    const { root, controller, api, first, other, expectUnchangedComparison } =
      await menuForOtherList();
    await click(root, controller, '[data-action="delete-list"]');
    api.deleteList.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValueOnce([first]);
    await click(promptDialog(), controller, ".gui-danger");
    await controller.confirmDelete();
    expect(api.deleteList).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("リストが見つかりません");
    expect(controller.state.lists).toEqual([first]);
    expectUnchangedComparison();
  });

  it("skips without answering, pauses when all pairs are held, then resumes without restart", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    api.nextPair.mockResolvedValueOnce(null);
    await click(root, controller, '[data-action="skip-comparison"]');
    expect(api.answer).not.toHaveBeenCalled();
    expect(controller.state.active).toEqual(state);
    expect(root.textContent).toContain("比較できるペアをすべて保留しました");
    expect(root.querySelector(".converged-banner")).toBeNull();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    await settle(controller);
    expect(api.answer).not.toHaveBeenCalled();
    await click(root, controller, '[data-action="resume-skipped-comparisons"]');
    expect(root.querySelectorAll("[data-answer]")).toHaveLength(5);
    expect(root.textContent).toContain("情報が足りないのでスキップ");
    await click(root, controller, '[data-answer="a_weak"]');
    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(controller.state.active?.comparisonCount).toBe(1);
  });

  it("disables skipping and preference answers while the next candidate is pending", async () => {
    const { root, controller, api, pair } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    let finish!: () => void;
    api.nextPair.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(pair);
        }),
    );
    button(root, '[data-action="skip-comparison"]').click();
    expect(button(root, '[data-action="skip-comparison"]').disabled).toBe(true);
    expect(button(root, '[data-answer="equal"]').disabled).toBe(true);
    button(root, '[data-action="skip-comparison"]').click();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    expect(api.answer).not.toHaveBeenCalled();
    expect(api.nextPair).toHaveBeenCalledTimes(2);
    finish();
    await settle(controller);
    expect(button(root, '[data-action="skip-comparison"]').disabled).toBe(false);
  });

  it("defers reading credentials until the user requests a search or opens settings", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    expect(api.searchSettings).not.toHaveBeenCalled();
    expect(root.querySelector("dialog")?.textContent).toContain("APIキーを安全に保存・読み出す");
    expect(root.querySelector("dialog")?.textContent).toContain("macOS");
    expect(root.querySelector('[data-form="search-images"] button[type="submit"]')).toBeNull();
    expect(
      button(root, '[data-form="search-images"] [data-action="check-search-settings"]').disabled,
    ).toBe(false);
    expect(button(root, '[data-action="local-image"]').disabled).toBe(false);
    await click(root, controller, 'dialog [data-view="settings"]');
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(root.textContent).not.toContain("未確認");
    expect(root.querySelector(".settings-card button[type=submit]")).toBeNull();
    expect(
      root.querySelectorAll(
        ".settings-card button[aria-label=疎通テスト][title=疎通テスト]:disabled",
      ),
    ).toHaveLength(2);
    expect(api.setApiKey).not.toHaveBeenCalled();
  });

  it.each(["gear", "image", "bulk"])(
    "loads saved settings from %s without making external requests or saving secrets",
    async (origin) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockResolvedValueOnce({
        ...openAiSettings,
        ...catalog,
        braveConfigured: true,
        openaiConfigured: true,
        defaultProvider: "brave",
      });
      await controller.initialize();
      if (origin !== "gear") {
        await click(
          root,
          controller,
          origin === "image"
            ? '[data-action="image"][data-id="10"]'
            : '[data-action="bulk-images"]',
        );
      }
      expect(api.searchSettings).not.toHaveBeenCalled();
      await click(
        root,
        controller,
        origin === "gear" ? '[data-view="settings"]' : 'dialog [data-view="settings"]',
      );
      expect(api.searchSettings).toHaveBeenCalledOnce();
      expect(root.querySelector<HTMLSelectElement>("#openaiModel")?.value).toBe("saved-model");
      for (const key of ["#braveKey", "#openaiKey"]) {
        const input = root.querySelector<HTMLInputElement>(key)!;
        expect(input.value).toBe("");
        expect(input.placeholder).toMatch(/^•+$/);
        input.focus();
        // A masked placeholder has no editable text. A no-op input event is not a deletion.
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.blur();
      }
      expect(
        root.querySelector('[data-action="check-search-settings"], [data-action="remove-key"]'),
      ).toBeNull();
      expect(root.textContent).not.toMatch(
        /Image search powered by|プラグのボタン|APIキーを安全に保存/,
      );
      expect(
        root.querySelector(".settings-grid > :last-child")?.getAttribute("data-provider"),
      ).toBe("openai");
      expect(root.querySelector(".settings-grid + .gui-version")).not.toBeNull();
      await controller.flushSettings();
      expect(api.setApiKey).not.toHaveBeenCalled();
      expect(api.testSearchConnection).not.toHaveBeenCalled();
      expect(api.openAiModels).not.toHaveBeenCalled();
      expect(api.connectChatGpt).not.toHaveBeenCalled();
    },
  );

  it.each(["cancel button", "Escape"] as const)(
    "warns before resetting and cancels with %s",
    async (dismissal) => {
      const { root, controller, api, state } = setup();
      await controller.initialize();
      openListActions(root);
      button(root, '[data-action="reset-comparisons"]').focus();
      await click(root, controller, '[data-action="reset-comparisons"]');
      const warning = promptDialog().textContent;
      expect(warning).toContain(state.name);
      expect(warning).toContain("比較履歴・評価・比較回数");
      expect(warning).toContain("元に戻せません");
      expect(warning).toContain("項目・タグ・画像は残ります");
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
      expect(api.answer).not.toHaveBeenCalled();
      if (dismissal === "Escape") await escapePrompt(promptDialog());
      else await click(promptDialog(), controller, ".gui-actions button:first-child");
      expect(api.resetComparisons).not.toHaveBeenCalled();
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(button(root, listRow));
      expect(root.querySelector<HTMLElement>("#list-actions")?.hidden).toBe(true);
    },
  );

  it("shows the fresh ranking and Tier, keeps images and tags, and allows a new answer", async () => {
    const { root, controller, api, state, pair } = setup();
    const initial = withLocalImage({
      ...state,
      tags: [{ id: 1, listId: state.id, name: "果物" }],
      items: state.items.map((item) => ({ ...item, tagIds: [1] })),
    });
    const saved = {
      ...initial,
      comparisonCount: 20,
      convergence: { ...initial.convergence, converged: true },
      items: initial.items.map((item) => ({
        ...item,
        rating: { mu: 30, sigma: 2 },
        comparisonCount: 20,
      })),
    };
    api.getList.mockResolvedValue(saved);
    api.resetComparisons.mockResolvedValue(initial);
    await controller.initialize();
    expect(root.querySelector(".converged-banner")).not.toBeNull();
    openListActions(root);
    await click(root, controller, '[data-action="reset-comparisons"]');
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.resetComparisons).toHaveBeenCalledExactlyOnceWith(state.id);
    expect(root.querySelector("dialog, .converged-banner")).toBeNull();
    expect(root.querySelector(".page-header")?.textContent).toContain("0 回の比較");
    expect(root.querySelector(".list-link")?.textContent).toContain("0 回比較");
    expect(root.querySelectorAll(".rank-row")).toHaveLength(2);
    expect(root.querySelector(".rank-row")?.textContent).toContain("りんご");
    expect(root.querySelector(".rank-row img")?.getAttribute("src")).toBe(
      "asset:///images/picked.png",
    );
    expect(root.querySelector(".tag-filter")?.textContent).toContain("果物");
    await click(root, controller, '[data-view="tier"]');
    expect(root.querySelectorAll("#tier-C + .tier-items .tier-card")).toHaveLength(2);
    api.resumeList.mockResolvedValue(initial);
    api.nextPair.mockResolvedValue({ ...pair, revision: initial.revision });
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="a_weak"]');
    expect(api.answer).toHaveBeenCalledWith(
      expect.objectContaining({ revision: initial.revision }),
      "a_weak",
    );
  });

  it.each(["comparison", "select", "create", "duplicate", "import", "add"] as const)(
    "does not read credentials during normal %s operations",
    async (operation) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      if (operation === "comparison") {
        await click(root, controller, '[data-view="compare"]');
        await click(root, controller, '[data-answer="equal"]');
        expect(api.answer).toHaveBeenCalledOnce();
      } else if (operation === "select") {
        await click(root, controller, '[data-action="select-list"][data-id="1"]');
      } else if (operation === "create") {
        await click(root, controller, '[data-action="create-list"]');
        const input = root.querySelector<HTMLInputElement>("#name-input");
        if (!input) throw new Error("Missing list name input");
        input.value = "新しいリスト";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await click(root, controller, '[data-form="save-name"] button[type="submit"]');
        expect(api.createList).toHaveBeenCalledOnce();
      } else if (operation === "duplicate") {
        openListActions(root);
        await click(root, controller, '[data-action="duplicate-list"]');
        expect(api.duplicateList).toHaveBeenCalledOnce();
      } else if (operation === "import") {
        await click(root, controller, '[data-action="import-list"]');
        await click(root, controller, '[data-action="confirm-import"]');
        expect(api.importList).toHaveBeenCalledOnce();
      } else {
        const input = root.querySelector<HTMLTextAreaElement>("textarea");
        if (!input) throw new Error("Missing item input");
        input.value = "ぶどう";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await click(root, controller, '[data-form="add-items"] button[type="submit"]');
        expect(api.addItems).toHaveBeenCalledOnce();
      }
      expect(api.searchSettings).not.toHaveBeenCalled();
      expect(api.searchImages).not.toHaveBeenCalled();
      expect(api.setApiKey).not.toHaveBeenCalled();
    },
  );

  it("leaves both fields editable after a declined automatic read and retries when reopened", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    api.searchSettings.mockRejectedValueOnce(new Error("ユーザーが確認をキャンセルしました"));
    await click(root, controller, '[data-view="settings"]');
    expect(root.querySelectorAll(".settings-card [role=alert]")).toHaveLength(2);
    for (const key of ["#braveKey", "#openaiKey"]) {
      const input = root.querySelector<HTMLInputElement>(key)!;
      expect(input.disabled).toBe(false);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await controller.flushSettings();
    expect(api.setApiKey).not.toHaveBeenCalled();
    await click(root, controller, '[data-action="select-list"][data-id="1"]');
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="equal"]');
    expect(api.answer).toHaveBeenCalledOnce();
    expect(api.searchSettings).toHaveBeenCalledOnce();
    await click(root, controller, '[data-view="settings"]');
    expect(root.querySelectorAll(".settings-card [role=alert]")).toHaveLength(0);
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
  });

  it("does not clear a previously configured key if reopening cannot read it", async () => {
    const { root, controller, api } = setup();
    api.searchSettings
      .mockResolvedValueOnce({
        ...openAiSettings,
        braveConfigured: true,
        defaultProvider: "brave",
      })
      .mockRejectedValueOnce(new Error("Access denied"));
    await controller.initialize();
    await controller.navigate("settings");
    expect(root.querySelector<HTMLInputElement>("#braveKey")?.placeholder).toMatch(/^•+$/);
    controller.closeSettings();
    await controller.navigate("settings");
    const input = root.querySelector<HTMLInputElement>("#braveKey")!;
    expect(input.placeholder).toBe("APIキーを入力");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await controller.flushSettings();
    expect(api.setApiKey).not.toHaveBeenCalled();
    expect(controller.state.settings?.braveConfigured).toBe(true);
  });

  it.each(["result", "error"] as const)(
    "serializes explicit image retries and ignores a cancelled native lookup's late %s",
    async (outcome) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      let finishOld: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishOld = () =>
              outcome === "result"
                ? resolve({
                    ...openAiSettings,
                    verifiedProviders: ["openai"] as SearchProvider[],
                    braveConfigured: false,
                    ...catalog,
                    openaiConfigured: true,
                    defaultProvider: "openai",
                  })
                : reject(new Error("古いキー確認に失敗しました"));
          }),
      );
      const oldRead = controller.checkSearchSettings();
      expect(controller.state.busy).toBe(true);
      await click(root, controller, '[data-action="close-modal"]');
      await click(root, controller, '[data-action="image"][data-id="11"]');
      expect(api.searchSettings).toHaveBeenCalledOnce();
      expect(controller.state.checkedProviders).toEqual([]);
      let finishCurrent: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCurrent = () =>
              resolve({
                ...openAiSettings,
                verifiedProviders: ["brave"] as SearchProvider[],
                braveConfigured: true,
                defaultProvider: "brave",
              });
          }),
      );
      const currentRead = controller.checkSearchSettings();
      expect(controller.state.busy).toBe(true);
      expect(api.searchSettings).toHaveBeenCalledOnce();
      finishOld();
      await oldRead;
      await vi.waitFor(() => expect(api.searchSettings).toHaveBeenCalledTimes(2));
      expect(controller.state.checkedProviders).toEqual([]);
      expect(controller.state.settings).toBeNull();
      expect(root.querySelector("dialog")?.textContent).toContain("みかん");
      expect(root.querySelector('dialog [role="alert"]')).toBeNull();
      expect(root.querySelector('[data-form="search-images"] button[type="submit"]')).toBeNull();
      expect(
        button(root, '[data-form="search-images"] [data-action="check-search-settings"]').disabled,
      ).toBe(true);
      finishCurrent();
      await currentRead;
      expect(controller.state.settings?.braveConfigured).toBe(true);
      expect(button(root, '[data-form="search-images"] button[type="submit"]').disabled).toBe(
        false,
      );
      expect(api.searchImages).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["brave", "Backspace", "openai"],
    ["openai", "Delete", "brave"],
  ] as const)("removes only the masked %s key on %s", async (provider, key, peer) => {
    const { root, controller, api } = setup();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      ...catalog,
      braveConfigured: true,
      openaiConfigured: true,
      verifiedProviders: ["brave", "openai"],
      defaultProvider: "brave",
    });
    await controller.initialize();
    await controller.navigate("settings");
    const input = root.querySelector<HTMLInputElement>(`#${provider}Key`)!;
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    await controller.flushSettings();
    expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith(provider, "");
    expect(controller.availableBulkProviders()).toEqual([peer]);
    expect(root.textContent).toContain("APIキーを削除しました。");
    expect(root.querySelector<HTMLInputElement>(`#${provider}Key`)?.placeholder).toBe(
      "APIキーを入力",
    );
    expect(root.querySelector<HTMLInputElement>(`#${peer}Key`)?.placeholder).toMatch(/^•+$/);
    expect(api.searchSettings).toHaveBeenCalledOnce();
  });

  it("offers report export only in ranking and tier views and keeps ZIP transfer separate", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    expect(root.querySelector('[data-action="export-report"]')).toBeNull();
    expect(button(root, '[data-action="export-list"]')).toBeDefined();
    for (const view of ["ranking", "tier"] as const) {
      await controller.navigate(view);
      const opener = button(root, '[data-action="export-report"]');
      opener.focus();
      await click(root, controller, '[data-action="export-report"]');
      expect(controller.state.modal).toEqual({ kind: "export-report", view });
      expect(root.querySelector<HTMLSelectElement>("#report-format")?.value).toBe("pdf");
      expect(root.querySelector<HTMLInputElement>("#export-include-images")?.checked).toBe(false);
      expect(root.querySelector("dialog")?.textContent).toContain("画像");
      expect(root.querySelector("dialog")?.textContent).not.toContain("比較履歴・評価は含みません");
      selectReportFormat(root, "html");
      await click(root, controller, '[data-action="confirm-report-export"]');
      expect(
        savedReportDocument(api, api.saveReport.mock.calls.length - 1).body.textContent,
      ).toContain("りんご");
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(button(root, '[data-action="export-report"]'));
      expect(root.querySelector(".notice")?.textContent).not.toBe("");
      await click(root, controller, '[data-action="export-report"]');
      expect(root.querySelector<HTMLSelectElement>("#report-format")?.value).toBe("pdf");
      await click(root, controller, '[data-action="close-modal"]');
    }
    await controller.navigate("compare");
    expect(root.querySelector('[data-action="export-report"]')).toBeNull();
    await controller.navigate("settings");
    expect(root.querySelector('[data-action="export-report"]')).toBeNull();
    expect(api.exportList).not.toHaveBeenCalled();
    expect(api.reportImages.mock.calls).toEqual([
      [state.id, state.revision, []],
      [state.id, state.revision, []],
    ]);
  });

  it.each([
    ["ranking", "pdf"],
    ["tier", "html"],
  ] as const)("saves %s as text only after opting into %s images", async (view, previous) => {
    const { root, controller, api, state } = setup();
    state.tags = [{ id: 3, listId: 1, name: "柑橘" }];
    state.items[1]!.tagIds = [3];
    state.items[1]!.image = { path: "/private/fruit.png", sourceUrl: "https://private.invalid" };
    await controller.initialize();
    await controller.navigate(view);
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="3"]');
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, previous);
    root.querySelector<HTMLInputElement>("#export-include-images")!.click();
    expect(controller.state.exportIncludeImages).toBe(true);
    selectReportFormat(root, "markdown");
    expect(root.querySelector("#report-format option[selected]")?.textContent).toBe(
      "Markdown (.md)",
    );
    expect(root.querySelector("#export-include-images, #export-image-help")).toBeNull();
    expect(root.querySelector("dialog")?.textContent).not.toContain("画像を含める");
    await click(root, controller, '[data-action="confirm-report-export"]');

    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(state.id, state.revision, []);
    expect(api.saveReport).toHaveBeenCalledExactlyOnceWith(
      "markdown",
      expect.any(Uint8Array),
      view,
    );
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(
      api.saveReport.mock.calls[0]![1],
    );
    expect(markdown).toContain("# 好きな果物\n\n絞り込み: 柑橘");
    expect(markdown).toContain(view === "ranking" ? "## ランキング" : "## Tier 表");
    expect(markdown).toContain("- 1位: みかん（Tier C、タグ: 柑橘）");
    expect(markdown).not.toMatch(/りんご|private|png|data:|https:/);
    expect(root.querySelector(".notice")?.textContent).toContain("Markdown");
    expect(root.querySelector("dialog")).toBeNull();
    expect(controller.state.selectedTagIds).toEqual([3]);
  });

  it.each(["close button", "Escape"] as const)(
    "returns focus when %s dismisses a report without starting native work",
    async (dismissal) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      await controller.navigate("ranking");
      button(root, '[data-action="export-report"]').focus();
      await click(root, controller, '[data-action="export-report"]');
      if (dismissal === "close button") button(root, '[data-action="close-modal"]').click();
      else root.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }));
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(button(root, '[data-action="export-report"]'));
      expect(api.saveReport).not.toHaveBeenCalled();
      expect(api.reportImages).not.toHaveBeenCalled();
    },
  );

  it.each(["ZIP", "PDF", "HTML"] as const)(
    "associates the %s image option with its label and warning and preserves focus when toggled",
    async (format) => {
      const { root, controller } = setup();
      await controller.initialize();
      if (format === "ZIP") openListActions(root);
      else await controller.navigate("ranking");
      await click(
        root,
        controller,
        `[data-action="export-${format === "ZIP" ? "list" : "report"}"]`,
      );
      if (format === "HTML") selectReportFormat(root, "html");
      const checkbox = root.querySelector<HTMLInputElement>("#export-include-images");
      if (!checkbox) throw new Error("Missing export image option");
      expect(checkbox.checked).toBe(false);
      expect(
        root.querySelector<HTMLLabelElement>('label[for="export-include-images"]')?.control,
      ).toBe(checkbox);
      const helpId = checkbox.getAttribute("aria-describedby");
      expect(helpId).toBeTruthy();
      expect(root.querySelector(`#${helpId}`)?.textContent).toBe(
        "画像は既定では含みません。再配布できる権利のある画像だけを含めてください。",
      );
      checkbox.focus();
      for (const checked of [true, false]) {
        const current = root.querySelector<HTMLInputElement>("#export-include-images")!;
        current.checked = checked;
        current.dispatchEvent(new Event("change", { bubbles: true }));
        expect(controller.state.exportIncludeImages).toBe(checked);
        const rendered = root.querySelector<HTMLInputElement>("#export-include-images");
        expect(rendered?.checked).toBe(checked);
        expect(document.activeElement).toBe(rendered);
      }
    },
  );

  it("keeps report options, escaped errors, and focus retryable after cancellation and failure", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    await controller.navigate("ranking");
    api.saveReport
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('<保存できません><img onerror="alert(1)">'));
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, "html");
    const checkbox = root.querySelector<HTMLInputElement>("#export-include-images");
    if (!checkbox) throw new Error("Missing report image option");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    button(root, '[data-action="confirm-report-export"]').focus();
    await click(root, controller, '[data-action="confirm-report-export"]');
    expect(root.querySelector("dialog")).not.toBeNull();
    expect(root.querySelector(".notice, [role=alert]")).toBeNull();
    expect(document.activeElement).toBe(button(root, '[data-action="confirm-report-export"]'));
    await click(root, controller, '[data-action="confirm-report-export"]');
    expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe(
      '<保存できません><img onerror="alert(1)">',
    );
    expect(root.querySelector("dialog img, dialog [onerror]")).toBeNull();
    expect(root.querySelector<HTMLSelectElement>("#report-format")?.value).toBe("html");
    expect(root.querySelector<HTMLInputElement>("#export-include-images")?.checked).toBe(true);
    expect(controller.state.active).toEqual(state);
    await click(root, controller, '[data-action="confirm-report-export"]');
    expect(api.saveReport).toHaveBeenCalledTimes(3);
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(button(root, '[data-action="export-report"]'));
  });

  it("disables report options, navigation, filters, dismissal, and repeated saves while saving", async () => {
    const { root, controller, api, state } = setup();
    state.tags = [{ id: 3, listId: 1, name: "対象" }];
    state.items[0]!.tagIds = [3];
    let finish!: () => void;
    api.saveReport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(false);
        }),
    );
    await controller.initialize();
    await controller.navigate("ranking");
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, "html");
    button(root, '[data-action="confirm-report-export"]').focus();
    button(root, '[data-action="confirm-report-export"]').click();
    await vi.waitFor(() => expect(api.saveReport).toHaveBeenCalledOnce());
    expect(controller.state.busy).toBe(true);
    for (const selector of [
      '[data-action="confirm-report-export"]',
      '[data-action="close-modal"]',
      '[data-action="export-report"]',
      '[data-action="toggle-tag"][data-id="3"]',
      '.tabs [data-view="tier"]',
    ])
      expect(button(root, selector).disabled).toBe(true);
    expect(root.querySelector<HTMLSelectElement>("#report-format")?.disabled).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#export-include-images")?.disabled).toBe(true);
    button(root, '[data-action="confirm-report-export"]').click();
    root.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(root.querySelector("dialog")).not.toBeNull();
    expect(api.saveReport).toHaveBeenCalledOnce();
    finish();
    await settle(controller);
    expect(button(root, '[data-action="confirm-report-export"]').disabled).toBe(false);
    expect(document.activeElement).toBe(button(root, '[data-action="confirm-report-export"]'));
  });

  it("exports escaped list, item, and tag names as text with the selected AND filter", async () => {
    const { root, controller, api, state } = setup();
    const hostile = '<script>alert("export")</script><img src=x onerror="alert(1)">&';
    state.name = `果物 ${hostile}`;
    state.tags = [
      { id: 3, listId: 1, name: hostile },
      { id: 4, listId: 1, name: "共通" },
    ];
    state.items[0]!.name = `項目 ${hostile}`;
    state.items[0]!.tagIds = [3, 4];
    state.items[1]!.name = "対象外の項目";
    state.items[1]!.tagIds = [3];
    await controller.initialize();
    await controller.navigate("ranking");
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="3"]');
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="4"]');
    const visibleNames = [...root.querySelectorAll(".rank-row h3")].map((node) => node.textContent);
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, "html");
    await click(root, controller, '[data-action="confirm-report-export"]');
    const report = savedReportDocument(api);
    expect(report.body.textContent).toContain(state.name);
    expect(report.body.textContent).toContain(state.items[0]!.name);
    expect(report.body.textContent).toContain(hostile);
    expect(report.body.textContent).not.toContain("対象外の項目");
    expect([...report.querySelectorAll("tbody td.name")].map((node) => node.textContent)).toEqual(
      visibleNames,
    );
    expect([...report.querySelectorAll("tbody th")].map((cell) => cell.textContent)).toEqual(["1"]);
    expect(report.querySelector("script, img, [onerror], [onclick]")).toBeNull();
    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(state.id, state.revision, []);
    expect(controller.state.selectedTagIds).toEqual([3, 4]);
  });

  it("exports the selected Tier view using the full list range before applying AND filters", async () => {
    const { root, controller, api, state } = setup();
    const template = state.items[0]!;
    state.tags = [
      { id: 3, listId: 1, name: "対象" },
      { id: 4, listId: 1, name: "共通" },
    ];
    state.items = [
      { ...template, id: 1, name: "最高評価", rating: { mu: 50, sigma: 8 }, tagIds: [] },
      { ...template, id: 42, name: "Bに残る項目", rating: { mu: 30, sigma: 8 }, tagIds: [3, 4] },
      { ...template, id: 7, name: "片方のタグのみ", rating: { mu: 20, sigma: 8 }, tagIds: [3] },
      { ...template, id: 2, name: "最低評価", rating: { mu: 0, sigma: 8 }, tagIds: [] },
    ];
    await controller.initialize();
    await controller.navigate("tier");
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="3"]');
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="4"]');
    const visibleTiers = [...root.querySelectorAll(".tier-row")].map((row) => [
      row.querySelector(".tier-label")?.textContent,
      [...row.querySelectorAll(".tier-name")].map((node) => node.textContent),
    ]);
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, "html");
    await click(root, controller, '[data-action="confirm-report-export"]');
    const report = savedReportDocument(api);
    expect(report.querySelector("h2")?.textContent).toContain("Tier 表");
    expect(
      [...report.querySelectorAll(".tier")].map((row) => [
        row.querySelector("h3")?.textContent,
        [...row.querySelectorAll(".name")].map((node) => node.textContent),
      ]),
    ).toEqual(visibleTiers);
    expect([...report.querySelectorAll("section > h3")].map((label) => label.textContent)).toEqual([
      "S",
      "A",
      "B",
      "C",
      "D",
    ]);
    const entry = [...report.querySelectorAll("li")].find((node) =>
      node.textContent?.includes("Bに残る項目"),
    );
    expect(entry?.closest("section")?.querySelector("h3")?.textContent).toBe("B");
    expect(report.querySelectorAll("li")).toHaveLength(1);
    for (const excluded of ["最高評価", "片方のタグのみ", "最低評価"])
      expect(report.body.textContent).not.toContain(excluded);
    expect(report.querySelector("table")).toBeNull();
    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(state.id, state.revision, []);
  });

  it("exports a valid empty filtered report without including unmatched items", async () => {
    const { root, controller, api, state } = setup();
    state.tags = [{ id: 3, listId: 1, name: "未割当" }];
    await controller.initialize();
    await controller.navigate("ranking");
    await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="3"]');
    await click(root, controller, '[data-action="export-report"]');
    selectReportFormat(root, "html");
    await click(root, controller, '[data-action="confirm-report-export"]');
    const report = savedReportDocument(api);
    expect(report.body.textContent).toContain("未割当");
    expect(report.body.textContent).not.toContain("りんご");
    expect(report.body.textContent).not.toContain("みかん");
    expect(report.body.textContent).toContain("項目");
    expect(api.saveReport).toHaveBeenCalledOnce();
  });

  it("exports without images by default, explains redistribution, and resets opt-in when reopened", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    openListActions(root);
    const opener = button(root, '[data-action="export-list"]');
    opener.focus();
    await click(root, controller, '[data-action="export-list"]');
    expect(root.querySelector<HTMLInputElement>("#export-include-images")?.checked).toBe(false);
    expect(root.querySelector("dialog")?.textContent).toContain("ZIP ファイルに保存します");
    expect(root.querySelector("dialog")?.textContent).toContain("比較履歴・評価は含みません");
    expect(root.querySelector("dialog")?.textContent).toContain("再配布できる権利のある画像");
    await click(root, controller, '[data-action="confirm-export"]');
    expect(api.exportList).toHaveBeenCalledExactlyOnceWith(1, false);
    expect(root.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(button(root, listRow));
    expect(root.querySelector(".notice")?.textContent).toBe("リストをエクスポートしました。");

    openListActions(root);
    await click(root, controller, '[data-action="export-list"]');
    const checkbox = root.querySelector<HTMLInputElement>("#export-include-images");
    if (!checkbox) throw new Error("Missing image option");
    checkbox.focus();
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.activeElement).toBe(root.querySelector("#export-include-images"));
    await click(root, controller, '[data-action="confirm-export"]');
    expect(api.exportList).toHaveBeenLastCalledWith(1, true);
    openListActions(root);
    await click(root, controller, '[data-action="export-list"]');
    expect(root.querySelector<HTMLInputElement>("#export-include-images")?.checked).toBe(false);
  });

  it.each(["close button", "Escape"] as const)(
    "returns focus after %s cancels a transfer modal without opening a native dialog",
    async (dismissal) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      for (const action of ["export-list", "import-list"] as const) {
        if (action === "export-list") openListActions(root);
        button(root, `[data-action="${action}"]`).focus();
        await click(root, controller, `[data-action="${action}"]`);
        if (dismissal === "close button") button(root, '[data-action="close-modal"]').click();
        else root.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }));
        expect(root.querySelector("dialog")).toBeNull();
        expect(document.activeElement).toBe(
          button(root, action === "export-list" ? listRow : '[data-action="import-list"]'),
        );
      }
      expect(api.exportList).not.toHaveBeenCalled();
      expect(api.importList).not.toHaveBeenCalled();
    },
  );

  it("keeps the export dialog retryable after native cancellation and escaped errors", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    api.exportList
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("<保存できません>"));
    openListActions(root);
    await click(root, controller, '[data-action="export-list"]');
    await click(root, controller, '[data-action="confirm-export"]');
    expect(root.querySelector("dialog")).not.toBeNull();
    expect(root.querySelector(".notice, [role=alert]")).toBeNull();
    expect(document.activeElement).toBe(button(root, '[data-action="confirm-export"]'));
    await click(root, controller, '[data-action="confirm-export"]');
    expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe("<保存できません>");
    expect(root.querySelector("保存できません")).toBeNull();
    expect(controller.state.active).toEqual(state);
    await click(root, controller, '[data-action="confirm-export"]');
    expect(api.exportList).toHaveBeenCalledTimes(3);
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["export", "import"] as const)(
    "disables transfer controls and prevents dismissal during a pending %s",
    async (operation) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      let finish: (() => void) | undefined;
      if (operation === "export")
        api.exportList.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve(false);
            }),
        );
      else
        api.importList.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve(null);
            }),
        );
      if (operation === "export") openListActions(root);
      await click(root, controller, `[data-action="${operation}-list"]`);
      button(root, `[data-action="confirm-${operation}"]`).click();
      expect(controller.state.busy).toBe(true);
      for (const action of [
        `confirm-${operation}`,
        "close-modal",
        "import-list",
        "export-list",
        "select-list",
      ])
        expect(button(root, `[data-action="${action}"]`).disabled).toBe(true);
      if (operation === "export")
        expect(root.querySelector<HTMLInputElement>("#export-include-images")?.disabled).toBe(true);
      root.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }));
      expect(root.querySelector("dialog")).not.toBeNull();
      if (!finish) throw new Error("Native operation did not start");
      finish();
      await settle(controller);
      expect(button(root, `[data-action="confirm-${operation}"]`).disabled).toBe(false);
      expect(document.activeElement).toBe(button(root, `[data-action="confirm-${operation}"]`));
    },
  );

  it("imports from the empty app after picker cancellation and an invalid file, preserving retry and focus", async () => {
    const { root, controller, api, state } = setup();
    api.listSummaries.mockResolvedValueOnce([]);
    api.importList
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("ファイルが破損しています。"));
    await controller.initialize();
    expect(root.querySelector(".welcome")).not.toBeNull();
    button(root, '[data-action="import-list"]').focus();
    await click(root, controller, '[data-action="import-list"]');
    expect(root.querySelector("dialog")?.textContent).toContain("エクスポートした ZIP ファイル");
    expect(root.querySelector("dialog")?.textContent).toContain("既存のリストは変更せず");
    await click(root, controller, '[data-action="confirm-import"]');
    expect(root.querySelector("dialog")).not.toBeNull();
    expect(root.querySelector(".notice, [role=alert]")).toBeNull();
    await click(root, controller, '[data-action="confirm-import"]');
    expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe(
      "ファイルが破損しています。",
    );
    expect(controller.state.active).toBeNull();
    await click(root, controller, '[data-action="confirm-import"]');
    expect(api.importList).toHaveBeenCalledTimes(3);
    expect(api.createList).not.toHaveBeenCalled();
    expect(root.querySelector("h1")?.textContent).toBe(state.name);
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector(".notice")?.textContent).toBe(
      "新しいリストとしてインポートしました。",
    );
    expect(document.activeElement).toBe(button(root, '[data-action="import-list"]'));
  });

  it("shows the committed imported list and existing sidebar list when the later refresh fails", async () => {
    const { root, controller, api, state } = setup();
    const imported = {
      ...state,
      id: 2,
      name: "取り込んだ果物",
      items: state.items.map((item) => ({ ...item, id: item.id + 10, listId: 2 })),
    };
    await controller.initialize();
    api.importList.mockResolvedValueOnce(imported);
    api.listSummaries.mockRejectedValueOnce(new Error("一覧の取得に失敗しました。"));
    await click(root, controller, '[data-action="import-list"]');
    await click(root, controller, '[data-action="confirm-import"]');
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector("h1")?.textContent).toBe(imported.name);
    expect(root.querySelectorAll('[data-action="select-list"]')).toHaveLength(2);
    expect(
      root.querySelector('[data-action="select-list"][data-id="2"]')?.getAttribute("aria-current"),
    ).toBe("true");
    expect(root.querySelector(".notice")?.textContent).toBe(
      "新しいリストとしてインポートしました。",
    );
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(
      "インポート後のリスト一覧を更新できませんでした",
    );
    expect(root.querySelector("#item-names")).not.toBeNull();
    expect(api.importList).toHaveBeenCalledTimes(1);
  });

  it("shows score-based tiers from left to right while keeping the ranking and updating after an answer", async () => {
    const { root, controller, api, state, pair } = setup();
    const items = [50, 41, 39, 30, 20, 10].map((mu, index) => ({
      ...state.items[0]!,
      id: 10 + index,
      name: `項目${index + 1}`,
      rating: { mu, sigma: 8 },
    }));
    const ranked = { ...state, items };
    api.getList.mockResolvedValueOnce(ranked);
    api.resumeList.mockResolvedValueOnce(ranked);
    await controller.initialize();

    await click(root, controller, '.tabs [data-view="tier"]');
    expect(controller.state.view).toBe("tier");
    const namesByTier = () =>
      [...root.querySelectorAll(".tier-row")].map((row) => [
        row.querySelector(".tier-label")?.textContent,
        [...row.querySelectorAll(".tier-name")].map((name) => name.textContent),
      ]);
    expect(namesByTier()).toEqual([
      ["S", ["項目1"]],
      ["A", ["項目2", "項目3"]],
      ["B", ["項目4"]],
      ["C", ["項目5"]],
      ["D", ["項目6"]],
    ]);
    const tierItems = root.querySelector(".tier-row:nth-child(2) .tier-items");
    if (!(tierItems instanceof HTMLOListElement)) throw new Error("Missing Tier row");
    expect(tierItems.tabIndex).toBe(0);
    expect(tierItems.getAttribute("role")).toBe("list");
    tierItems.focus();
    expect(document.activeElement).toBe(tierItems);
    expect(root.querySelector(".tier-rank")).toBeNull();
    expect(root.querySelector(".tier-table")?.textContent).not.toMatch(/\d+ 位/);

    await click(root, controller, '.tabs [data-view="ranking"]');
    expect(
      [...root.querySelectorAll(".ranking-list .rank-row h3")].map((name) => name.textContent),
    ).toEqual(items.map((item) => item.name));
    expect([...root.querySelectorAll(".rank-number")].map((rank) => rank.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    await click(root, controller, '.tabs [data-view="tier"]');
    await click(root, controller, '.tabs [data-view="compare"]');
    const updated = {
      ...ranked,
      revision: 6,
      comparisonCount: 1,
      items: [
        items[0]!,
        items[2]!,
        { ...items[1]!, rating: { mu: 32, sigma: 8 } },
        ...items.slice(3),
      ],
    };
    api.answer.mockResolvedValueOnce(updated);
    api.nextPair.mockResolvedValueOnce({ ...pair, revision: 6 });
    await click(root, controller, '[data-answer="a_weak"]');
    await controller.navigate("tier");
    expect(namesByTier()).toEqual([
      ["S", ["項目1"]],
      ["A", ["項目3"]],
      ["B", ["項目2", "項目4"]],
      ["C", ["項目5"]],
      ["D", ["項目6"]],
    ]);
    expect(root.querySelector(".tier-rank")).toBeNull();
    expect(root.querySelector(".tier-table")?.textContent).not.toMatch(/\d+ 位/);
  });

  it("shows an empty Tier table prompt when the list has no items", async () => {
    const { root, controller, api, state } = setup();
    api.getList.mockResolvedValueOnce({ ...state, items: [] });
    await controller.initialize();
    await click(root, controller, '.tabs [data-view="tier"]');
    expect(root.textContent).toContain("項目を追加すると、ここに Tier 表が表示されます。");
    expect(root.querySelector(".tier-table")).toBeNull();
  });

  it.each([
    ["ranking", false],
    ["ranking", true],
    ["tier", false],
    ["tier", true],
  ] as const)(
    "uses only the Compare tab from %s when converged is %s and preserves answering and focus",
    async (view, converged) => {
      const { root, controller, api, state } = setup();
      api.getList.mockResolvedValueOnce({
        ...state,
        convergence: { ...state.convergence, converged },
      });
      await controller.initialize();
      await click(root, controller, `.tabs [data-view="${view}"]`);

      expect(root.querySelectorAll('[data-view="compare"]')).toHaveLength(1);
      expect(root.querySelector('section [data-view="compare"]')).toBeNull();
      const tab = button(root, '.tabs [data-view="compare"]');
      expect(tab.textContent).toBe("比較する");
      expect(tab.disabled).toBe(false);
      tab.focus();
      tab.click();
      await settle(controller);

      expect(controller.state.view).toBe("compare");
      expect(document.activeElement).toBe(button(root, '.tabs [data-view="compare"]'));
      expect(root.querySelectorAll("[data-answer]")).toHaveLength(5);
      expect(root.querySelector('[data-action="skip-comparison"]')).not.toBeNull();
      await click(root, controller, '[data-answer="a_weak"]');
      expect(api.answer).toHaveBeenCalledOnce();
    },
  );

  it("keeps Tier focus when a cancelled credential read finishes", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    let finishRead: (settings: Awaited<ReturnType<AppApi["searchSettings"]>>) => void = () => {};
    api.searchSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const reading = controller.navigate("settings");
    await click(root, controller, '[data-action="select-list"][data-id="1"]');
    await click(root, controller, '.tabs [data-view="tier"]');
    const row = root.querySelector<HTMLElement>(".tier-items");
    if (!row) throw new Error("Missing Tier row");
    row.focus();
    finishRead({
      ...openAiSettings,
      braveConfigured: false,
      defaultProvider: "brave",
    });
    await reading;
    expect(root.querySelector(".tier-items")).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(controller.state.settings).toBeNull();
    expect(api.searchSettings).toHaveBeenCalledOnce();
  });

  it.each([
    [false, false, null, false],
    [true, false, "brave", false],
    [false, true, "openai", false],
    [true, true, null, true],
  ] as const)(
    "offers explained bulk registration after explicitly checking Brave=%s and OpenAI=%s",
    async (braveConfigured, openaiConfigured, selected, chooseProvider) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      api.searchSettings.mockResolvedValueOnce({
        ...openAiSettings,
        verifiedProviders: ["brave", "openai"],
        braveConfigured,
        ...catalog,
        openaiConfigured,
        defaultProvider: "brave",
      });
      expect(button(root, '[data-action="bulk-images"]').disabled).toBe(false);
      await click(root, controller, '[data-action="bulk-images"]');
      expect(root.querySelector("dialog")?.textContent).toContain("APIキーを安全に保存・読み出す");
      expect(root.querySelector("dialog")?.textContent).toContain("macOS");
      expect(api.searchSettings).not.toHaveBeenCalled();
      expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(true);
      await click(root, controller, '[data-action="check-search-settings"]');
      expect(api.searchSettings).toHaveBeenCalledOnce();
      expect(root.textContent).toContain("画像未登録 2 件");
      expect(controller.state.bulkProvider).toBe(selected);
      const selector = root.querySelector<HTMLSelectElement>("#bulk-provider");
      expect(Boolean(selector)).toBe(chooseProvider);
      if (selector) {
        expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(true);
        selector.value = "openai";
        selector.dispatchEvent(new Event("change", { bubbles: true }));
        expect(controller.state.bulkProvider).toBe("openai");
      }
      expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(
        !braveConfigured && !openaiConfigured,
      );
      expect(api.autoRegisterImage).not.toHaveBeenCalled();
    },
  );

  it("reuses loaded credentials when returning from settings without rereading", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    expect(button(root, '[data-action="bulk-images"]').disabled).toBe(false);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["openai"] as SearchProvider[],
      braveConfigured: false,
      ...catalog,
      openaiConfigured: true,
      defaultProvider: "openai",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    await click(root, controller, '[data-action="bulk-images"]');
    expect(controller.state.bulkProvider).toBe("openai");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(false);
  });

  it("keeps bulk credential failure distinct from unconfigured keys and permits an explicit retry", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    api.searchSettings.mockRejectedValueOnce(new Error("keyring unavailable"));
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    expect(root.querySelector("dialog")?.textContent).toContain("確認できません");
    expect(root.querySelector("dialog")?.textContent).not.toContain("未設定");
    expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(true);
    expect(button(root, '[data-action="check-search-settings"]').disabled).toBe(false);
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await click(root, controller, '[data-action="check-search-settings"]');
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
    expect(controller.state.bulkProvider).toBe("brave");
    expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(false);
  });

  it("disables bulk start during an explicit credential recheck while keeping cancellation available", async () => {
    const { root, controller, api } = setup();
    const configured = {
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave" as const,
    };
    api.searchSettings.mockResolvedValue(configured);
    await controller.initialize();
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    expect(controller.state.bulkProvider).toBe("brave");
    expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(false);

    let finishRecheck: () => void = () => {};
    api.searchSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRecheck = () => resolve(configured);
        }),
    );
    button(root, '[data-action="check-search-settings"]').click();
    expect(controller.state.busy).toBe(true);
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
    try {
      expect(button(root, '[data-action="close-modal"]').disabled).toBe(false);
      expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(true);
      expect(api.autoRegisterImage).not.toHaveBeenCalled();
    } finally {
      finishRecheck();
      await settle(controller);
    }
    expect(controller.state.bulkProvider).toBe("brave");
    expect(button(root, '[data-action="start-bulk-images"]').disabled).toBe(false);
    expect(api.autoRegisterImage).not.toHaveBeenCalled();
  });

  it("processes only missing images and reloads the list after registration", async () => {
    const { root, controller, api, state } = setup();
    api.getList.mockResolvedValueOnce(withLocalImage(state));
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    const updated = {
      ...withLocalImage(state),
      revision: state.revision + 1,
      items: state.items.map((item) => ({
        ...item,
        image: { path: `/images/${item.id}.png`, sourceUrl: "https://example.com" },
      })),
    };
    api.autoRegisterImage.mockResolvedValueOnce("registered");
    api.getList.mockResolvedValueOnce(updated);
    await click(root, controller, '[data-action="bulk-images"]');
    expect(root.textContent).toContain("画像未登録 1 件");
    await click(root, controller, '[data-action="start-bulk-images"]');
    expect(api.autoRegisterImage).toHaveBeenCalledExactlyOnceWith(1, 11, "brave");
    expect(controller.state.active).toEqual(updated);
    expect(root.textContent).toContain("1 件を登録、0 件を見送り");
    await click(promptDialog("notice"), controller, ".gui-actions button:first-child");
    expect(root.textContent).toContain("1 件を登録、0 件を見送り");
  });

  it("stops after the active item and keeps its partial result", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    let finish: (outcome: "registered") => void = () => {};
    api.autoRegisterImage.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    api.getList.mockResolvedValueOnce(withLocalImage(state));
    await click(root, controller, '[data-action="bulk-images"]');
    button(root, '[data-action="start-bulk-images"]').click();
    await vi.waitFor(() => expect(api.autoRegisterImage).toHaveBeenCalledOnce());
    await controller.runBulkImages();
    expect(api.autoRegisterImage).toHaveBeenCalledOnce();
    expect(root.querySelector('[data-action="close-modal"]')).toBeNull();
    root.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(controller.state.bulkRun?.running).toBe(true);
    button(root, '[data-action="stop-bulk-images"]').click();
    expect(controller.state.bulkRun?.stopping).toBe(true);
    finish("registered");
    await settle(controller);
    expect(api.autoRegisterImage).toHaveBeenCalledOnce();
    expect(controller.state.bulkRun).toMatchObject({
      done: 1,
      total: 2,
      registered: 1,
      stopped: true,
    });
    expect(controller.state.active?.items[0]?.image).not.toBeNull();
    expect(root.textContent).toContain("1 / 2 件を処理");
  });

  it("shows partial counts and reloads after a search service error", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    api.autoRegisterImage
      .mockResolvedValueOnce("registered")
      .mockRejectedValueOnce(new Error("API利用上限"));
    api.getList.mockResolvedValueOnce(withLocalImage(state));
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="start-bulk-images"]');
    expect(api.autoRegisterImage).toHaveBeenCalledTimes(2);
    expect(controller.state.bulkRun).toMatchObject({ done: 1, registered: 1 });
    expect(root.textContent).toContain("1 件を登録、0 件を見送り");
    expect(promptDialog("notice").textContent).toContain("API利用上限");
    await click(promptDialog("notice"), controller, ".gui-actions button:first-child");
    expect(root.textContent).toContain("API利用上限");
  });

  it("counts unavailable images as skipped and continues with the next item", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    api.autoRegisterImage.mockResolvedValueOnce("unavailable").mockResolvedValueOnce("skipped");
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="start-bulk-images"]');
    expect(api.autoRegisterImage).toHaveBeenNthCalledWith(1, 1, 10, "brave");
    expect(api.autoRegisterImage).toHaveBeenNthCalledWith(2, 1, 11, "brave");
    expect(controller.state.bulkRun).toMatchObject({ done: 2, registered: 0, skipped: 2 });
  });

  it("loads managed image references through their protocol and preserves legacy absolute images", async () => {
    const { root, controller, api, state } = setup(
      (path, protocol) => `${protocol}://localhost/${encodeURIComponent(path)}`,
    );
    const references = ["c21901c2-7226-43e9-8548-c17f286c17e2.png", "/legacy/images/old.png"];
    api.getList.mockResolvedValueOnce({
      ...state,
      items: state.items.map((item, index) => ({
        ...item,
        image: { path: references[index]!, sourceUrl: null },
      })),
    });
    await controller.initialize();
    const urls = [...root.querySelectorAll<HTMLImageElement>(".item-image")].map((image) =>
      image.getAttribute("src"),
    );
    expect(urls).toEqual([
      "pairrank-image://localhost/c21901c2-7226-43e9-8548-c17f286c17e2.png",
      "asset://localhost/%2Flegacy%2Fimages%2Fold.png",
    ]);
  });

  const preferences: [string, Preference][] = [
    ["Aが大好き", "a_strong"],
    ["Aが好き", "a_weak"],
    ["同じ", "equal"],
    ["Bが好き", "b_weak"],
    ["Bが大好き", "b_strong"],
  ];

  it.each(preferences)(
    "saves %s against the actual displayed A and B",
    async (label, preference) => {
      const { root, controller, api, pair } = setup();
      await controller.initialize();
      await click(root, controller, '[data-view="compare"]');
      expect(root.querySelector(".side-a h3")?.textContent).toBe("みかん");
      expect(root.querySelector(".side-b h3")?.textContent).toBe("りんご");
      const answer = Array.from(root.querySelectorAll("button")).find((element) =>
        element.textContent?.startsWith(label),
      );
      if (!answer) throw new Error(`Missing answer: ${label}`);
      answer.click();
      await settle(controller);
      expect(api.answer).toHaveBeenCalledExactlyOnceWith(pair, preference);
    },
  );

  it("does not treat typing in the bulk input or pressing a key with a modal open as an answer", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    const input = root.querySelector("textarea");
    if (!(input instanceof HTMLTextAreaElement)) throw new Error("Missing bulk input");
    input.value = " item one \r\n\nitem two";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    const form = root.querySelector('[data-form="add-items"]');
    if (!form) throw new Error("Missing add form");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
    expect(api.addItems).toHaveBeenCalledExactlyOnceWith(1, ["item one", "item two"]);
    await controller.startComparison();
    await controller.openModal({ kind: "rename-list", listId: 1 });
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "5", bubbles: true }));
    expect(api.answer).not.toHaveBeenCalled();
    controller.closeModal();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "5", bubbles: true }));
    await settle(controller);
    expect(api.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), "b_strong");
  });

  it("preserves item drafts when returning from settings to the same list", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    const input = root.querySelector("textarea");
    if (!(input instanceof HTMLTextAreaElement)) throw new Error("Missing bulk input");
    input.value = "あとで登録する果物\nぶどう";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click(root, controller, '[data-view="settings"]');
    await click(root, controller, '[data-action="select-list"][data-id="1"]');
    const restored = root.querySelector("textarea");
    if (!(restored instanceof HTMLTextAreaElement)) throw new Error("Missing restored bulk input");
    expect(restored.value).toBe("あとで登録する果物\nぶどう");
  });

  it.each(["existing list", "new list"] as const)(
    "keeps navigation to the %s available while reading credentials on the settings screen",
    async (destination) => {
      const { root, controller, api } = setup();
      if (destination === "new list") api.listSummaries.mockResolvedValueOnce([]);
      await controller.initialize();
      let finish: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                ...openAiSettings,
                verifiedProviders: ["openai"] as SearchProvider[],
                braveConfigured: false,
                ...catalog,
                openaiConfigured: true,
                defaultProvider: "openai",
              });
          }),
      );
      const reading = controller.navigate("settings");
      const navigation =
        destination === "existing list"
          ? '[data-action="select-list"][data-id="1"]'
          : '[data-action="create-list"]';
      expect(button(root, navigation).disabled).toBe(false);
      expect(root.querySelector<HTMLInputElement>("#braveKey")?.disabled).toBe(true);
      await click(root, controller, navigation);
      expect(controller.state.busy).toBe(false);
      finish();
      await reading;
      expect(controller.state.settings).toBeNull();
      if (destination === "existing list") {
        expect(controller.state.view).toBe("items");
        expect(root.querySelector("h1")?.textContent).toBe("好きな果物");
      } else {
        expect(controller.state.modal).toEqual({ kind: "create-list" });
        expect(root.querySelector("dialog")).not.toBeNull();
      }
    },
  );

  it.each([
    ["pending", "button"],
    ["failed", "Escape"],
  ] as const)(
    "retries %s settings on reopening after cancelling list creation with %s while preserving drafts",
    async (initial, dismissal) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      controller.state.drafts.braveKey = "unsaved key";
      let finishOld: () => void = () => {};
      if (initial === "pending") {
        api.searchSettings.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishOld = () =>
                resolve({
                  ...openAiSettings,
                  braveConfigured: false,
                  defaultProvider: "brave",
                });
            }),
        );
      } else api.searchSettings.mockRejectedValueOnce(new Error("initial settings read failed"));
      const firstRead = controller.navigate("settings");
      if (initial === "failed") await firstRead;
      const opener = '[data-action="create-list"]';
      await click(root, controller, opener);
      let finishCurrent: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCurrent = () =>
              resolve({
                ...openAiSettings,
                verifiedProviders: ["brave"] as SearchProvider[],
                braveConfigured: true,
                defaultProvider: "brave",
              });
          }),
      );
      if (dismissal === "button") button(root, '[data-action="close-modal"]').click();
      else {
        const dialog = root.querySelector("dialog");
        if (!dialog) throw new Error("Missing create-list dialog");
        dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      }
      expect(root.querySelector("dialog:not(.gui-settings)")).toBeNull();
      expect(root.querySelector("dialog.gui-settings[open]")).not.toBeNull();
      expect(controller.state.readPending).toBeNull();
      expect(api.searchSettings).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(button(root, opener));
      expect(button(root, '[data-action="select-list"][data-id="1"]').disabled).toBe(false);
      controller.closeSettings();
      button(root, '[data-view="settings"]').click();
      expect(controller.state.readPending).toBe("settings");
      if (initial === "pending") {
        expect(api.searchSettings).toHaveBeenCalledTimes(1);
        finishOld();
        await firstRead;
      }
      await vi.waitFor(() => expect(api.searchSettings).toHaveBeenCalledTimes(2));
      finishCurrent();
      await settle(controller);
      expect(root.querySelector("#brave-connection")?.textContent).toBe("接続できました");
      expect(root.querySelector("dialog.gui-settings[open]")).not.toBeNull();
      const key = root.querySelector("#braveKey");
      if (!(key instanceof HTMLInputElement)) throw new Error("Missing API key input");
      expect(key.value).toBe("unsaved key");
      expect(root.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("allows leaving an explicit retry after modal cancellation without losing focus or drafts", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    controller.state.drafts.items = "unsaved item";
    api.searchSettings.mockRejectedValueOnce(new Error("initial settings read failed"));
    await controller.navigate("settings");
    await click(root, controller, '[data-action="create-list"]');
    let failRead: () => void = () => {};
    api.searchSettings.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRead = () => reject(new Error("abandoned retry failed"));
        }),
    );
    button(root, '[data-action="close-modal"]').click();
    expect(controller.state.readPending).toBeNull();
    expect(api.searchSettings).toHaveBeenCalledTimes(1);
    controller.closeSettings();
    const retry = controller.navigate("settings");
    expect(controller.state.readPending).toBe("settings");
    const navigation = '[data-action="select-list"][data-id="1"]';
    await click(root, controller, navigation);
    failRead();
    await retry;
    expect(controller.state.view).toBe("items");
    expect(controller.state.busy).toBe(false);
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(button(root, navigation));
    const input = root.querySelector("textarea");
    if (!(input instanceof HTMLTextAreaElement)) throw new Error("Missing bulk input");
    expect(input.value).toBe("unsaved item");
  });

  it("finishes a pending autosave after navigation without checking or enabling the key", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await controller.navigate("settings");
    let finishWrite: () => void = () => {};
    api.setApiKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = resolve;
        }),
    );
    controller.editSearchSetting("brave", "saved-key");
    const saving = controller.flushSettings();
    const navigation = '[data-action="select-list"][data-id="1"]';
    expect(button(root, navigation).disabled).toBe(false);
    await click(root, controller, navigation);
    finishWrite();
    await saving;
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(root.querySelector("h1")?.textContent).toBe("好きな果物");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(controller.state.settings?.braveConfigured).toBe(true);
    expect(controller.state.busy).toBe(false);
  });

  it("keeps keyboard shortcuts working after navigation and answer buttons are replaced", async () => {
    const { root, controller, api, pair } = setup();
    const pressKeyAtFocus = (key: string) => {
      const focused = document.activeElement;
      if (!focused) throw new Error("No focused element receives keyboard input");
      focused.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    };
    await controller.initialize();
    const navigation = button(root, '[data-view="compare"]');
    navigation.focus();
    navigation.click();
    await settle(controller);
    expect(navigation.isConnected).toBe(false);
    expect(document.activeElement).toBe(button(root, '.tabs [data-view="compare"]'));
    pressKeyAtFocus("1");
    await settle(controller);
    expect(api.answer).toHaveBeenNthCalledWith(1, pair, "a_strong");

    const answer = button(root, '[data-answer="equal"]');
    answer.focus();
    answer.click();
    await settle(controller);
    expect(answer.isConnected).toBe(false);
    expect(document.activeElement).toBe(button(root, '[data-answer="equal"]'));
    pressKeyAtFocus("2");
    await settle(controller);
    expect(api.answer).toHaveBeenNthCalledWith(2, { ...pair, revision: 6 }, "equal");
    expect(api.answer).toHaveBeenNthCalledWith(3, { ...pair, revision: 7 }, "a_weak");

    await controller.openModal({ kind: "rename-list", listId: 1 });
    const input = root.querySelector("#name-input");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing modal input");
    input.focus();
    pressKeyAtFocus("5");
    button(root, '[data-action="close-modal"]').focus();
    pressKeyAtFocus("5");
    expect(api.answer).toHaveBeenCalledTimes(3);
  });

  it("keeps focus on the clicked view button when another button still has native focus", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    button(root, '.tabs [data-view="items"]').focus();
    await click(root, controller, '.tabs [data-view="ranking"]');
    expect(document.activeElement).toBe(button(root, '.tabs [data-view="ranking"]'));
  });

  it.each(["scrollTop", "scrollLeft"] as const)(
    "preserves list %s through busy and completed renders",
    async (axis) => {
      const { root, controller, api, state } = setup();
      api.listSummaries.mockResolvedValue(
        Array.from({ length: 40 }, (_, index) => ({
          id: index + 1,
          name: `リスト ${index + 1}`,
          itemCount: 2,
          comparisonCount: 0,
          converged: false,
        })),
      );
      await controller.initialize();
      let finish: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      api.getList.mockImplementationOnce(async () => {
        await pending;
        return { ...state, id: 30, name: "リスト 30" };
      });
      const lists = root.querySelector<HTMLElement>(".lists");
      if (!lists) throw new Error("Missing list navigation");
      lists[axis] = 600;
      const selector = '[data-action="select-list"][data-id="30"]';
      button(root, selector).focus({ preventScroll: true });
      button(root, selector).click();
      expect(controller.state.busy).toBe(true);
      const busyLists = root.querySelector<HTMLElement>(".lists");
      if (!busyLists) throw new Error("Missing busy list navigation");
      expect(busyLists).not.toBe(lists);
      expect(busyLists[axis]).toBe(600);
      busyLists[axis] = 720;
      finish();
      await settle(controller);
      const completedLists = root.querySelector<HTMLElement>(".lists");
      expect(completedLists).not.toBe(busyLists);
      expect(completedLists?.[axis]).toBe(720);
      expect(document.activeElement).toBe(button(root, selector));
      expect(button(root, selector).getAttribute("aria-current")).toBe("true");
    },
  );

  it.each(["items", "credentials"] as const)(
    "preserves %s input focus and selection through a retry after an invalid form submission",
    async (formKind) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      if (formKind === "credentials") await controller.navigate("settings");
      const selector = formKind === "items" ? "#item-names" : "#braveKey";
      const input = root.querySelector(selector);
      if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
        throw new Error("Missing form input");
      }
      const form = input.form;
      const submit =
        formKind === "items"
          ? form?.querySelector("button[type=submit]")
          : root.querySelector(".connection-test");
      if (!(submit instanceof HTMLButtonElement)) throw new Error("Missing form submit button");
      submit.focus();
      submit.click();
      expect(api.addItems).not.toHaveBeenCalled();
      expect(api.setApiKey).not.toHaveBeenCalled();
      input.focus();
      input.value = "編集して再試行";
      input.setSelectionRange(2, 5);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      let fail: (reason: Error) => void = () => {};
      const pending = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      if (formKind === "items") api.addItems.mockReturnValueOnce(pending);
      else api.setApiKey.mockReturnValueOnce(pending);
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      const writing = controller.flushSettings();
      expect(controller.state.busy).toBe(formKind === "items");
      fail(new Error("保存に失敗しました"));
      await writing;
      await settle(controller);
      const restored = root.querySelector(selector);
      if (!(restored instanceof HTMLInputElement || restored instanceof HTMLTextAreaElement)) {
        throw new Error("Missing restored input");
      }
      expect(document.activeElement).toBe(restored);
      expect(restored.value).toBe("編集して再試行");
      expect([restored.selectionStart, restored.selectionEnd]).toEqual([2, 5]);
    },
  );

  it.each(["input", "button"] as const)(
    "does not transfer form %s focus to a different list after concurrent deletion",
    async (origin) => {
      const { root, controller, api, state } = setup();
      await controller.initialize();
      const input = root.querySelector("textarea");
      if (!(input instanceof HTMLTextAreaElement)) throw new Error("Missing item input");
      input.value = "新しい項目";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const second = { ...state, id: 2, name: "別のリスト" };
      api.listSummaries.mockResolvedValue([
        { id: 2, name: second.name, itemCount: 2, comparisonCount: 0, converged: false },
      ]);
      api.getList.mockResolvedValueOnce(second);
      if (origin === "input") {
        input.focus();
        input.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      } else {
        const submit = button(root, '[data-form="add-items"] button[type="submit"]');
        submit.focus();
        submit.click();
      }
      await settle(controller);
      expect(controller.state.active?.id).toBe(2);
      expect(document.activeElement).toBe(root);
    },
  );

  it.each(["sidebar", "settings", "form", "answer"] as const)(
    "restores the %s button after an asynchronous operation",
    async (operation) => {
      const { root, controller, api, state, pair } = setup();
      const second = { ...state, id: 2, name: "別のリスト" };
      api.listSummaries.mockResolvedValue([
        { id: 1, name: state.name, itemCount: 2, comparisonCount: 0, converged: false },
        { id: 2, name: second.name, itemCount: 2, comparisonCount: 0, converged: false },
      ]);
      await controller.initialize();
      let finish: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let selector: string;
      if (operation === "sidebar") {
        selector = '[data-action="select-list"][data-id="2"]';
        api.getList.mockImplementationOnce(async () => {
          await pending;
          return second;
        });
      } else if (operation === "settings") {
        api.searchSettings.mockResolvedValue({
          ...openAiSettings,
          braveConfigured: false,
          openaiConfigured: true,
          defaultProvider: "openai",
        });
        await controller.navigate("settings");
        selector = '[data-action="refresh-openai-models"]';
        api.openAiModels.mockImplementationOnce(async () => {
          await pending;
          return [];
        });
      } else if (operation === "form") {
        selector = '[data-form="add-items"] button[type="submit"]';
        const input = root.querySelector("textarea");
        if (!(input instanceof HTMLTextAreaElement)) throw new Error("Missing item input");
        input.value = "新しい項目";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        api.addItems.mockImplementationOnce(async () => {
          await pending;
          return state;
        });
      } else {
        await controller.startComparison();
        selector = '[data-answer="b_weak"]';
        api.answer.mockImplementationOnce(async () => {
          await pending;
          return { ...state, revision: 6, comparisonCount: 1 };
        });
        api.nextPair.mockResolvedValueOnce({ ...pair, revision: 6 });
      }
      const before = button(root, selector);
      before.focus();
      before.click();
      expect(controller.state.busy).toBe(true);
      expect(before.isConnected).toBe(false);
      expect(button(root, selector).disabled).toBe(true);
      finish();
      await settle(controller);
      expect(document.activeElement).toBe(button(root, selector));
      expect(button(root, selector).disabled).toBe(false);
    },
  );

  it("uses a safe focus fallback when answering settles the list and removes the answer button", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    await controller.startComparison();
    api.answer.mockResolvedValueOnce({
      ...state,
      revision: 6,
      convergence: { ...state.convergence, converged: true },
    });
    await click(root, controller, '[data-answer="equal"]');
    expect(controller.state.view).toBe("ranking");
    expect(root.querySelector("[data-answer]")).toBeNull();
    expect(document.activeElement).toBe(root);
  });

  it.each([
    ['[data-action="delete-item"][data-id="10"]', "deleteItem", "キャンセル"],
    ['[data-action="delete-list"]', "deleteList", "いいえ"],
    ['[data-action="reset-comparisons"]', "resetComparisons", "キャンセル"],
  ] as const)("reopens %s safely when %s fails", async (opener, method, dismiss) => {
    const { root, controller, api } = setup();
    await controller.initialize();
    if (method !== "deleteItem") openListActions(root);
    await click(root, controller, opener);
    const modal = controller.state.modal;
    api[method].mockRejectedValueOnce(new Error("操作に失敗しました"));
    button(promptDialog(), ".gui-danger").focus();
    await click(promptDialog(), controller, ".gui-danger");
    expect(controller.state.modal).toBe(modal);
    const retry = promptDialog();
    expect(retry.querySelector('[role="alert"]')?.textContent).toBe("操作に失敗しました");
    const cancel = button(retry, ".gui-actions button:first-child");
    expect(cancel.textContent).toBe(dismiss);
    expect(document.activeElement).toBe(cancel);
    await escapePrompt(retry);
    expect(api[method]).toHaveBeenCalledOnce();
    expect(controller.state.modal).toBeNull();
  });

  it.each([
    ['[data-action="image"][data-id="10"]', '[data-action="no-image"]', "removeImage"],
    ['[data-action="image"][data-id="10"]', '[data-action="local-image"]', "setLocalImage"],
    [
      '[data-action="rename-item"][data-id="10"]',
      '[data-form="save-name"] button[type="submit"]',
      "renameItem",
    ],
    [
      '[data-action="image"][data-id="10"]',
      '[data-form="search-images"] button[type="submit"]',
      "searchImages",
    ],
  ] as const)("keeps focus in %s on %s when %s fails", async (opener, retrySelector, method) => {
    const { root, controller, api, state } = setup();
    if (method === "removeImage") api.getList.mockResolvedValueOnce(withLocalImage(state));
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.initialize();
    await click(root, controller, opener);
    if (method === "searchImages")
      await click(root, controller, '[data-action="check-search-settings"]');
    const modal = controller.state.modal;
    if (method === "renameItem") {
      const input = root.querySelector("#name-input");
      if (!(input instanceof HTMLInputElement)) throw new Error("Missing name input");
      input.value = "変更する名前";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    api[method].mockRejectedValueOnce(new Error("操作に失敗しました"));
    const retry = button(root, retrySelector);
    retry.focus();
    retry.click();
    await settle(controller);
    expect(controller.state.modal).toEqual(modal);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("操作に失敗しました");
    expect(document.activeElement).toBe(button(root, retrySelector));
  });

  it("does not transfer an action's focus to a newly opened dialog for another item", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="delete-item"][data-id="10"]');
    button(promptDialog(), ".gui-danger").focus();
    await controller.openModal({ kind: "delete-item", itemId: 11 });
    expect(promptDialog().textContent).toContain("みかん");
    expect(document.activeElement).not.toBe(button(promptDialog(), ".gui-danger"));
  });

  it("shows whitespace-only name validation in the dialog and keeps the focused submit button", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="create-list"]');
    const input = root.querySelector("#name-input");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing name input");
    input.value = "   ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const selector = '[data-form="save-name"] button[type="submit"]';
    const submit = button(root, selector);
    submit.focus();
    submit.click();
    await settle(controller);
    expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe(
      "名前を入力してください。",
    );
    expect(document.activeElement).toBe(button(root, selector));
    expect(api.createList).not.toHaveBeenCalled();
  });

  it.each([
    ["list", '[data-action="rename-list"]', "renameList", "好きな果物"],
    ["item", '[data-action="rename-item"][data-id="10"]', "renameItem", "りんご"],
  ] as const)(
    "closes an unchanged %s rename and restores its opener focus",
    async (kind, opener, method, name) => {
      const { root, controller, api } = setup();
      await controller.initialize();
      if (kind === "list") openListActions(root);
      await click(root, controller, opener);
      const input = root.querySelector("#name-input");
      if (!(input instanceof HTMLInputElement)) throw new Error("Missing name input");
      input.value = `  ${name}  `;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await click(root, controller, '[data-form="save-name"] button[type="submit"]');
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(button(root, kind === "list" ? listRow : opener));
      expect(api[method]).not.toHaveBeenCalled();
    },
  );

  it("requires a confirmation before deletion and cancellation preserves the item", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="delete-item"][data-id="10"]');
    expect(promptDialog().textContent).toContain("りんご");
    expect(api.deleteItem).not.toHaveBeenCalled();
    await click(promptDialog(), controller, ".gui-actions button:first-child");
    expect(root.querySelector("dialog")).toBeNull();
    expect(controller.state.active).toEqual(state);
    api.deleteItem.mockResolvedValue({
      ...state,
      items: state.items.filter((item) => item.id !== 10),
    });
    await click(root, controller, '[data-action="delete-item"][data-id="10"]');
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.deleteItem).toHaveBeenCalledExactlyOnceWith(1, 10);
    expect(root.querySelector("dialog")).toBeNull();
    expect(root.querySelectorAll(".item-row")).toHaveLength(1);
  });

  it.each([
    ["create list", '[data-action="create-list"]', "save"],
    ["rename list", '[data-action="rename-list"]', "save"],
    ["rename item", '[data-action="rename-item"][data-id="10"]', "save"],
    ["image", '[data-action="image"][data-id="10"]', "image"],
    ["delete list", '[data-action="delete-list"]', "Escape"],
    ["delete item", '[data-action="delete-item"][data-id="10"]', "cancel"],
  ] as const)(
    "returns focus to the %s dialog's opener after it closes",
    async (_name, opener, completion) => {
      const { root, controller, api, state } = setup();
      if (completion === "image") {
        api.getList.mockResolvedValueOnce(withLocalImage(state));
        api.removeImage.mockResolvedValueOnce({ ...state, revision: state.revision + 1 });
      }
      await controller.initialize();
      const fromMenu = button(root, opener).closest("#list-actions");
      if (fromMenu) openListActions(root);
      await click(root, controller, opener);
      if (completion === "save") {
        controller.state.drafts.name = "保存する名前";
        await controller.saveName();
      } else if (completion === "image") {
        await click(root, controller, '[data-action="no-image"]');
      } else if (completion === "Escape") {
        await escapePrompt(promptDialog());
      } else {
        await click(promptDialog(), controller, ".gui-actions button:first-child");
      }
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(button(root, fromMenu ? listRow : opener));
    },
  );

  it.each(["item", "list"] as const)(
    "uses a safe focus fallback when the originating %s is deleted",
    async (deleted) => {
      const { root, controller, api, state } = setup();
      await controller.initialize();
      if (deleted === "item") {
        await click(root, controller, '[data-action="delete-item"][data-id="10"]');
        api.deleteItem.mockResolvedValueOnce({
          ...state,
          items: state.items.filter((item) => item.id !== 10),
        });
      } else {
        openListActions(root);
        await click(root, controller, '[data-action="delete-list"]');
        const remaining = { ...state, id: 2, name: "残りのリスト", items: [] };
        api.listSummaries.mockResolvedValueOnce([
          { id: 2, name: remaining.name, itemCount: 0, comparisonCount: 0, converged: false },
        ]);
        api.getList.mockResolvedValueOnce(remaining);
      }
      await click(promptDialog(), controller, ".gui-danger");
      expect(root.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(root);
    },
  );

  it.each(["cancel", "save"] as const)(
    "tracks the welcome create button separately from the sidebar when closing with %s",
    async (completion) => {
      const { root, controller, api } = setup();
      api.listSummaries.mockResolvedValueOnce([]);
      await controller.initialize();
      const selector = '.welcome [data-action="create-list"]';
      await click(root, controller, selector);
      if (completion === "save") {
        controller.state.drafts.name = "新しいリスト";
        await controller.saveName();
        expect(root.querySelector(selector)).toBeNull();
        expect(document.activeElement).toBe(root);
      } else {
        await click(root, controller, '[data-action="close-modal"]');
        expect(document.activeElement).toBe(button(root, selector));
      }
    },
  );

  it("keeps a created list selectable when refreshing the sidebar fails", async () => {
    const { root, controller, api, state } = setup();
    const created: ListState = { ...state, id: 2, name: "新しいリスト", items: [] };
    await controller.initialize();
    await click(root, controller, '[data-action="create-list"]');
    controller.state.drafts.name = created.name;
    api.createList.mockResolvedValueOnce(created);
    api.listSummaries.mockRejectedValueOnce(new Error("一覧の更新に失敗しました"));
    await controller.saveName();
    expect(root.querySelector('[data-action="select-list"][data-id="2"]')?.textContent).toContain(
      "新しいリスト",
    );
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("一覧の更新に失敗しました");
    await click(root, controller, '[data-action="select-list"][data-id="1"]');
    expect(root.querySelector("h1")?.textContent).toBe(state.name);
    api.getList.mockResolvedValueOnce(created);
    await click(root, controller, '[data-action="select-list"][data-id="2"]');
    expect(root.querySelector("h1")?.textContent).toBe(created.name);
    expect(root.querySelectorAll('[data-action="select-list"]')).toHaveLength(2);
  });

  it("duplicates the active list and opens the new list's items", async () => {
    const { root, controller, api, state } = setup();
    const copy: ListState = {
      ...state,
      id: 2,
      name: "好きな果物 のコピー",
      revision: 0,
      items: state.items.map((item) => ({ ...item, id: item.id + 10, listId: 2 })),
    };
    await controller.initialize();
    await click(root, controller, '.tabs [data-view="ranking"]');
    controller.state.drafts.items = "追加途中";
    controller.state.drafts.query = "画像検索途中";
    api.duplicateList.mockResolvedValueOnce(copy);
    api.listSummaries.mockResolvedValueOnce([
      { id: 1, name: state.name, itemCount: 2, comparisonCount: 0, converged: false },
      { id: 2, name: copy.name, itemCount: 2, comparisonCount: 0, converged: false },
    ]);

    openListActions(root);
    await click(root, controller, '[data-action="duplicate-list"]');

    expect(api.duplicateList).toHaveBeenCalledExactlyOnceWith(state.id);
    expect(controller.state.active).toEqual(copy);
    expect(controller.state.view).toBe("items");
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.drafts.query).toBe("");
    expect(root.querySelector("h1")?.textContent).toBe(copy.name);
    expect(
      root.querySelector('[data-action="select-list"][data-id="2"]')?.getAttribute("aria-current"),
    ).toBe("true");
    expect(root.querySelectorAll('[data-action="select-list"]')).toHaveLength(2);
    expect(root.querySelector("#item-names")).not.toBeNull();
  });

  it("shows a duplicate error and keeps the source list selected", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    controller.state.drafts.items = "追加途中";
    api.duplicateList.mockRejectedValueOnce(new Error("複製できませんでした"));

    openListActions(root);
    await click(root, controller, '[data-action="duplicate-list"]');

    expect(document.activeElement).toBe(button(root, listRow));
    expect(controller.state.active).toEqual(state);
    expect(controller.state.drafts.items).toBe("追加途中");
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("複製できませんでした");
    expect(
      root.querySelector('[data-action="select-list"][data-id="1"]')?.getAttribute("aria-current"),
    ).toBe("true");
  });

  it("recovers when the source list disappears before duplication", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    api.duplicateList.mockRejectedValueOnce(new Error("リストが見つかりません。"));
    api.listSummaries.mockResolvedValueOnce([]);

    openListActions(root);
    await click(root, controller, '[data-action="duplicate-list"]');

    expect(controller.state.active).toBeNull();
    expect(root.querySelector(".welcome")).not.toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("リストが見つかりません。");
  });

  it.each([
    ["brave", "keyring read failed"],
    ["openai", "keyring read failed"],
    ["brave", ""],
  ] as const)(
    "keeps the healthy provider usable when the %s key status cannot be read",
    async (unreadable, readError) => {
      const { root, controller, api } = setup();
      const healthy = unreadable === "brave" ? "openai" : "brave";
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: [healthy],
        braveConfigured: healthy === "brave",
        ...catalog,
        openaiConfigured: healthy === "openai",
        defaultProvider: healthy,
        errors: { [unreadable]: readError },
      });
      await controller.initialize();
      await controller.navigate("settings");
      const cards = [...root.querySelectorAll(".gui-settings .settings-card")];
      expect(cards[unreadable === "brave" ? 0 : 1]?.querySelector("[role=alert]")).not.toBeNull();
      const errorMessage = readError || "資格情報ストアから読み取れませんでした。";
      expect(cards[unreadable === "brave" ? 0 : 1]?.textContent).toContain(errorMessage);
      expect(cards[healthy === "brave" ? 0 : 1]?.textContent).toContain("接続できました");
      await controller.navigate("items");
      await controller.openModal({ kind: "image", itemId: 10 });
      const provider = root.querySelector<HTMLSelectElement>("#search-provider");
      expect(provider?.value).toBe(healthy);
      expect(button(root, '[data-form="search-images"] button[type="submit"]').disabled).toBe(
        false,
      );
      if (!provider) throw new Error("Missing provider selector");
      expect([...provider.options].map((option) => option.value)).toEqual([healthy]);
    },
  );

  it.each(["brave", "openai"] as const)(
    "requires a successful test of a new %s key after a failed settings read",
    async (provider) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockRejectedValue(new Error("keyring read failed"));
      await controller.initialize();
      await click(root, controller, '[data-view="settings"]');
      const input = root.querySelector(`[data-draft="${provider}Key"]`);
      if (!(input instanceof HTMLInputElement)) throw new Error("Missing API key input");
      input.value = "saved-key";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const plug = `[data-action="test-search-connection"][data-provider="${provider}"]`;
      if (provider === "openai") {
        expect(button(root, plug).disabled).toBe(true);
        await controller.flushSettings();
        api.searchSettings.mockResolvedValueOnce({
          ...openAiSettings,
          ...catalog,
          openaiConfigured: true,
          braveConfigured: false,
          defaultProvider: "openai",
          openaiModel: "",
        });
        await click(root, controller, '[data-action="refresh-openai-models"]');
        controller.editSearchSetting("model", "saved-model");
        await controller.flushSettings();
      }
      expect(button(root, plug).disabled).toBe(false);
      expect(controller.availableBulkProviders()).toEqual([]);
      button(root, plug).click();
      await vi.waitFor(() => expect(controller.availableBulkProviders()).toEqual([provider]));
      expect(api.testSearchConnection).toHaveBeenCalledExactlyOnceWith(
        provider,
        provider === "brave" ? null : { model: "saved-model", authMode: "api", profileId: null },
      );
      expect(root.querySelector(`#${provider}-connection`)?.textContent).toBe("接続できました");
      expect(api.searchSettings).toHaveBeenCalledTimes(provider === "brave" ? 1 : 2);
      expect(root.querySelectorAll(".settings-card [role=alert]")).toHaveLength(1);

      await controller.navigate("items");
      await click(root, controller, '[data-action="image"][data-id="10"]');
      expect(button(root, '[data-form="search-images"] button[type="submit"]').disabled).toBe(
        false,
      );
      const search = root.querySelector('[data-form="search-images"]');
      if (!search) throw new Error("Missing image search form");
      search.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await settle(controller);
      expect(api.searchImages).toHaveBeenCalledExactlyOnceWith(provider, "りんご");

      const select = root.querySelector("#search-provider");
      if (!(select instanceof HTMLSelectElement)) throw new Error("Missing search provider");
      expect([...select.options].map((option) => option.value)).toEqual([provider]);
    },
  );

  it("shows whitespace API-key validation, retains the form, and permits a corrected save", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await controller.navigate("settings");
    const input = root.querySelector("#braveKey");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing API key input");
    input.value = "   ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await controller.flushSettings();
    expect(root.querySelector("#brave-connection")?.textContent).toBe(
      "APIキーの形式が正しくありません。",
    );
    expect(button(root, ".connection-test").disabled).toBe(true);
    const restored = root.querySelector("#braveKey");
    if (!(restored instanceof HTMLInputElement)) throw new Error("Missing restored API key input");
    expect(restored.value).toBe("   ");
    expect(api.setApiKey).not.toHaveBeenCalled();
    restored.value = "saved-key";
    restored.dispatchEvent(new Event("input", { bubbles: true }));
    await controller.flushSettings();
    expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith("brave", "saved-key");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(controller.state.settings?.braveConfigured).toBe(true);
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.availableBulkProviders()).toEqual([]);
  });

  it("disables the settings button only during an explicit image credential check", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    let finish: () => void = () => {};
    api.searchSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              ...openAiSettings,
              braveConfigured: false,
              defaultProvider: "brave",
            });
        }),
    );
    await controller.openModal({ kind: "image", itemId: 10 });
    expect(api.searchSettings).not.toHaveBeenCalled();
    const reading = controller.checkSearchSettings();
    const selector = 'dialog [data-view="settings"]';
    expect(button(root, selector).disabled).toBe(true);
    button(root, selector).click();
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 10 });
    finish();
    await reading;
    expect(button(root, selector).disabled).toBe(false);
    await click(root, controller, selector);
    expect(controller.state.view).toBe("settings");
    expect(root.querySelector("dialog:not(.gui-settings)")).toBeNull();
    expect(root.querySelector("dialog.gui-settings[open]")).not.toBeNull();
  });

  it("does not offer an image removal mutation when the item already has no image", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    const remove = button(root, '[data-action="no-image"]');
    expect(remove.disabled).toBe(true);
    remove.click();
    expect(api.removeImage).not.toHaveBeenCalled();
    expect(controller.state.active).toEqual(state);
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 10 });
  });

  it("allows local images and no image while search API keys are unconfigured", async () => {
    const { root, controller, api, state } = setup();
    api.setLocalImage.mockResolvedValueOnce(
      withLocalImage({ ...state, revision: state.revision + 1 }),
    );
    api.removeImage.mockResolvedValueOnce({ ...state, revision: state.revision + 2 });
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    expect(root.querySelector('[data-form="search-images"] button[type="submit"]')).toBeNull();
    expect(
      button(root, '[data-form="search-images"] [data-action="check-search-settings"]').disabled,
    ).toBe(false);
    expect(button(root, '[data-action="local-image"]').disabled).toBe(false);
    expect(button(root, '[data-action="no-image"]').disabled).toBe(true);
    await click(root, controller, '[data-action="local-image"]');
    expect(api.setLocalImage).toHaveBeenCalledExactlyOnceWith(1, 10);
    await click(root, controller, '[data-action="image"][data-id="10"]');
    expect(button(root, '[data-action="no-image"]').disabled).toBe(false);
    await click(root, controller, '[data-action="no-image"]');
    expect(api.removeImage).toHaveBeenCalledExactlyOnceWith(1, 10);
    expect(controller.state.active?.items[0]?.image).toBeNull();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    expect(button(root, '[data-action="no-image"]').disabled).toBe(true);
    expect(api.searchImages).not.toHaveBeenCalled();
    expect(api.searchSettings).not.toHaveBeenCalled();
    expect(api.setApiKey).not.toHaveBeenCalled();
  });

  it("preserves image choices when the file picker is cancelled and closes after a successful retry", async () => {
    const { root, controller, api, state } = setup();
    const candidate: ImageCandidate = {
      id: "fruit",
      title: "Fruit image",
      previewUrl: "data:image/png;base64,AA==",
      sourceUrl: "https://example.org/fruit",
    };
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    api.searchImages.mockResolvedValueOnce([candidate]);
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    controller.state.drafts.query = "red apple";
    await controller.searchImages();
    api.listSummaries.mockClear();
    api.setLocalImage.mockResolvedValueOnce(null);
    await click(root, controller, '[data-action="local-image"]');
    expect(root.querySelector("dialog")).not.toBeNull();
    const query = root.querySelector("#image-query");
    if (!(query instanceof HTMLInputElement)) throw new Error("Missing image query");
    expect(query.value).toBe("red apple");
    expect(root.querySelectorAll(".image-result")).toHaveLength(1);
    expect(controller.state.candidates).toEqual([candidate]);
    expect(controller.state.searched).toBe(true);
    expect(controller.state.active).toEqual(state);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(api.listSummaries).not.toHaveBeenCalled();

    const saved: ListState = {
      ...state,
      items: state.items.map((item) => ({
        ...item,
        image: { path: "/images/picked.png", sourceUrl: null },
      })),
    };
    api.setLocalImage.mockResolvedValueOnce(saved);
    await click(root, controller, '[data-action="local-image"]');
    expect(root.querySelector("dialog")).toBeNull();
    expect(controller.state.active).toEqual(saved);
    expect(api.listSummaries).toHaveBeenCalledOnce();
  });

  it.each(["input", "button"] as const)(
    "shows whitespace query validation while preserving %s focus and permits retry",
    async (origin) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["brave"] as SearchProvider[],
        braveConfigured: true,
        defaultProvider: "brave",
      });
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      await click(root, controller, '[data-action="check-search-settings"]');
      const input = root.querySelector("#image-query");
      if (!(input instanceof HTMLInputElement)) throw new Error("Missing query input");
      input.value = "   ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const submitSelector = '[data-form="search-images"] button[type="submit"]';
      if (origin === "input") {
        input.focus();
        input.setSelectionRange(1, 2);
        input.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      } else {
        const submit = button(root, submitSelector);
        submit.focus();
        submit.click();
      }
      await settle(controller);
      expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe(
        "検索語は1〜400文字、50語以内で入力してください。",
      );
      expect(api.searchImages).not.toHaveBeenCalled();
      const restored = root.querySelector("#image-query");
      if (!(restored instanceof HTMLInputElement)) throw new Error("Missing restored query");
      expect(restored.value).toBe("   ");
      expect(document.activeElement).toBe(
        origin === "input" ? restored : button(root, submitSelector),
      );
      if (origin === "input")
        expect([restored.selectionStart, restored.selectionEnd]).toEqual([1, 2]);
      restored.value = "りんご";
      restored.dispatchEvent(new Event("input", { bubbles: true }));
      await click(root, controller, submitSelector);
      expect(api.searchImages).toHaveBeenCalledExactlyOnceWith("brave", "りんご");
      expect(root.querySelector('dialog [role="alert"]')).toBeNull();
    },
  );

  it.each([
    "検索結果は取得できましたが、表示できる画像を読み込めませんでした。通信状態を確認するか、検索語を変えて再試行してください。",
    "OpenAIの画像検索結果に利用できる画像URL・出典URLがありませんでした。検索語を変えて再試行してください。",
    "OpenAIのモデル「gpt-6-luna」は検索結果を返しましたが、画像が含まれていませんでした。検索語やモデルの画像検索への対応状況を確認してください。",
  ])(
    "does not show stale zero matches while retrying or after retrieval failure: %s",
    async (message) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        openaiAuthMode: "chatgpt",
        chatgptConnected: true,
        chatgptSharing: true,
        defaultProvider: "openai",
      });
      let rejectSearch!: (error: Error) => void;
      api.searchImages
        .mockResolvedValueOnce([])
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectSearch = reject;
            }),
        )
        .mockResolvedValueOnce([]);
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      await click(root, controller, '[data-action="check-search-settings"]');
      await controller.searchImages();
      expect(root.querySelector("dialog .empty")?.textContent).toContain(
        "画像が見つかりませんでした",
      );
      const pending = controller.searchImages();
      expect(root.querySelector("dialog .empty")).toBeNull();
      rejectSearch(new Error(message));
      await pending;
      expect(root.querySelector('dialog [role="alert"]')?.textContent).toBe(message);
      expect(root.querySelector("dialog .empty")).toBeNull();
      expect(controller.state.provider).toBe("openai");
      await controller.searchImages();
      expect(root.querySelector('dialog [role="alert"]')).toBeNull();
      expect(root.querySelector("dialog .empty")?.textContent).toContain(
        "画像が見つかりませんでした",
      );
    },
  );

  it("preserves old candidates and the item after switching provider and a search failure", async () => {
    const { root, controller, api, state } = setup();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      defaultProvider: "brave",
    });
    const candidate: ImageCandidate = {
      id: "candidate-1",
      title: "Fruit image",
      previewUrl: "data:image/png;base64,AA==",
      sourceUrl: "https://example.org/fruit",
    };
    api.searchImages
      .mockResolvedValueOnce([candidate])
      .mockRejectedValueOnce(new Error("検索サービスに接続できません"));
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    const search = () => {
      const form = root.querySelector('[data-form="search-images"]');
      if (!form) throw new Error("Missing image search");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    };
    search();
    await settle(controller);
    expect(api.searchImages).toHaveBeenNthCalledWith(1, "brave", "りんご");
    expect(root.querySelectorAll(".image-result")).toHaveLength(1);
    const provider = root.querySelector("#search-provider");
    if (!(provider instanceof HTMLSelectElement)) throw new Error("Missing provider");
    provider.value = "openai";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    expect(root.querySelectorAll(".image-result")).toHaveLength(1);
    search();
    await settle(controller);
    expect(api.searchImages).toHaveBeenNthCalledWith(2, "openai", "りんご");
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("接続できません");
    expect(controller.state.active).toEqual(state);
    expect(api.setRemoteImage).not.toHaveBeenCalled();
    const retryProvider = root.querySelector("#search-provider");
    if (!(retryProvider instanceof HTMLSelectElement)) throw new Error("Missing provider");
    retryProvider.value = "brave";
    retryProvider.dispatchEvent(new Event("change", { bubbles: true }));
    expect(controller.state.error).toBe("");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(controller.state.searched).toBe(true);
    expect(button(root, '[data-form="search-images"] button[type="submit"]').disabled).toBe(false);
  });

  it.each([
    ["image search", "close button"],
    ["image search", "Escape"],
    ["settings lookup", "close button"],
    ["settings lookup", "Escape"],
  ] as const)(
    "dismisses a pending %s with %s and ignores its late failure",
    async (request, dismissal) => {
      const { root, controller, api, state } = setup();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["brave"] as SearchProvider[],
        braveConfigured: true,
        defaultProvider: "brave",
      });
      await controller.initialize();
      let rejectRead: ((error: Error) => void) | undefined;
      const read = new Promise<never>((_, reject) => {
        rejectRead = reject;
      });
      let pending: Promise<void>;
      await click(root, controller, '[data-action="image"][data-id="10"]');
      if (request === "settings lookup") {
        api.searchSettings.mockReturnValueOnce(read);
        pending = controller.checkSearchSettings();
      } else {
        await click(root, controller, '[data-action="check-search-settings"]');
        api.searchImages.mockReturnValueOnce(read);
        pending = controller.searchImages();
      }
      expect(controller.state.busy).toBe(true);
      expect(button(root, '[data-action="local-image"]').disabled).toBe(true);
      if (dismissal === "close button") button(root, '[data-action="close-modal"]').click();
      else {
        const dialog = root.querySelector("dialog");
        if (!dialog) throw new Error("Missing image dialog");
        dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      }
      expect(root.querySelector("dialog")).toBeNull();
      expect(controller.state.busy).toBe(false);
      await controller.navigate("ranking");
      if (!rejectRead) throw new Error("The read was not started");
      rejectRead(new Error("古い読み込みに失敗しました"));
      await pending;
      expect(controller.state.view).toBe("ranking");
      expect(controller.state.active).toEqual(state);
      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(controller.state.candidates).toEqual([]);
    },
  );

  it.each(["result", "error"] as const)(
    "keeps an image write protected when a dismissed search returns a late %s",
    async (outcome) => {
      const { root, controller, api, state } = setup();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["brave"] as SearchProvider[],
        braveConfigured: true,
        defaultProvider: "brave",
      });
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      await click(root, controller, '[data-action="check-search-settings"]');
      let finishSearch: (() => void) | undefined;
      api.searchImages.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishSearch = () => {
              if (outcome === "result") resolve([]);
              else reject(new Error("古い検索に失敗しました"));
            };
          }),
      );
      const search = controller.searchImages();
      button(root, '[data-action="close-modal"]').click();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      let finishWrite: (() => void) | undefined;
      const saved = {
        ...state,
        items: state.items.map((item) => ({
          ...item,
          image: { path: "/images/new.png", sourceUrl: null },
        })),
      };
      api.setLocalImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishWrite = () => resolve(saved);
          }),
      );
      const write = controller.changeImage("local");
      if (!finishSearch || !finishWrite) throw new Error("The search and write must have started");
      finishSearch();
      await search;
      expect(controller.state.busy).toBe(true);
      expect(button(root, '[data-action="close-modal"]').disabled).toBe(true);
      button(root, '[data-action="close-modal"]').click();
      const dialog = root.querySelector("dialog");
      if (!dialog) throw new Error("The writing modal was closed");
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      expect(root.querySelector("dialog")).not.toBeNull();
      expect(root.querySelector('[role="alert"]')).toBeNull();
      await controller.changeImage("none");
      expect(api.removeImage).not.toHaveBeenCalled();
      finishWrite();
      await write;
      expect(controller.state.active).toEqual(saved);
      expect(controller.state.busy).toBe(false);
      expect(root.querySelector("dialog")).toBeNull();
    },
  );

  it("shows migration failure without exposing normal actions or resetting data", async () => {
    const { root, controller, api } = setup();
    api.listSummaries.mockRejectedValue(
      new Error("データベースの更新（バージョン2）に失敗しました"),
    );
    await controller.initialize();
    expect(root.textContent).toContain("データを開けませんでした");
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("バージョン2");
    expect(root.querySelector("button")).toBeNull();
    expect(api.getList).not.toHaveBeenCalled();
    expect(api.createList).not.toHaveBeenCalled();
    expect(api.deleteList).not.toHaveBeenCalled();
  });

  it("renders names, input values, and backend error text literally without injecting markup", async () => {
    const { root, controller, api, state } = setup();
    const text = `<img src=x onerror="alert(1)"><script>alert(2)</script>&"'`;
    state.name = text;
    for (const item of state.items) item.name = text;
    api.listSummaries.mockResolvedValue([
      { id: 1, name: text, itemCount: 2, comparisonCount: 0, converged: false },
    ]);
    await controller.initialize();
    expect(root.querySelector("h1")?.textContent).toBe(text);
    expect(root.querySelector(".item-row h3")?.textContent).toBe(text);
    expect(root.querySelector("script, img, [onerror]")).toBeNull();
    await controller.openModal({ kind: "rename-list", listId: 1 });
    const input = root.querySelector("#name-input");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing name field");
    expect(input.value).toBe(text);
    input.value = `${text}変更`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    api.renameList.mockRejectedValue(new Error(text));
    const form = root.querySelector('[data-form="save-name"]');
    if (!form) throw new Error("Missing name form");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(text);
    expect(root.querySelector("script, img, [onerror]")).toBeNull();
  });

  it.each(["ranking", "tier"] as const)(
    "shows every tag and toggles AND filtering, deselection, and empty results in %s",
    async (view) => {
      const { root, controller, state } = setup();
      const hostile = `<img src=x onerror="alert(1)">&`;
      state.tags = [
        { id: 3, listId: 1, name: hostile },
        { id: 4, listId: 1, name: "共通" },
        { id: 5, listId: 1, name: "未割当" },
      ];
      state.items = [
        { ...state.items[0]!, rating: { mu: 50, sigma: 8 }, tagIds: [4] },
        { ...state.items[1]!, rating: { mu: 30, sigma: 8 }, tagIds: [3, 4] },
        { ...state.items[0]!, id: 12, name: "レモン", rating: { mu: 20, sigma: 8 }, tagIds: [3] },
        { ...state.items[0]!, id: 13, name: "ぶどう", rating: { mu: 10, sigma: 8 }, tagIds: [] },
      ];
      await controller.initialize();
      await controller.navigate(view);
      const names = () =>
        [...root.querySelectorAll(view === "ranking" ? ".rank-row h3" : ".tier-name")].map(
          (node) => node.textContent,
        );
      const filter = (id: number) => `.tag-filter [data-action="toggle-tag"][data-id="${id}"]`;
      const pressed = () =>
        [...root.querySelectorAll('.tag-filter button[aria-pressed="true"]')].map(
          (node) => (node as HTMLButtonElement).dataset.id,
        );
      expect(names()).toEqual(["りんご", "みかん", "レモン", "ぶどう"]);
      expect(
        [...root.querySelectorAll('.tag-filter button[data-action="toggle-tag"]')].map(
          (node) => node.textContent,
        ),
      ).toEqual(state.tags.map((tag) => tag.name));
      expect(
        [...root.querySelectorAll('.tag-filter button[data-action="toggle-tag"]')].map((node) =>
          node.getAttribute("aria-pressed"),
        ),
      ).toEqual(["false", "false", "false"]);
      expect(root.querySelector(".tag-filter img, .tag-filter [onerror]")).toBeNull();
      expect(root.querySelectorAll('.tag-filter [aria-label="補足"]')).toHaveLength(
        view === "ranking" ? 1 : 0,
      );
      if (view === "tier") {
        expect(root.textContent).toContain("リスト全体の評価の最高値から最低値までを5等分");
        expect(
          [...root.querySelectorAll(".tier-name")].map((name) => name.getAttribute("title")),
        ).toEqual(names());
      }
      button(root, filter(3)).focus();
      await click(root, controller, filter(3));
      expect(document.activeElement).toBe(button(root, filter(3)));
      expect(names()).toEqual(["みかん", "レモン"]);
      await click(root, controller, filter(4));
      expect(pressed()).toEqual(["3", "4"]);
      expect(names()).toEqual(["みかん"]);
      const otherView = view === "ranking" ? "tier" : "ranking";
      await click(root, controller, `.tabs [data-view="${otherView}"]`);
      expect(pressed()).toEqual(["3", "4"]);
      expect(
        [...root.querySelectorAll(otherView === "ranking" ? ".rank-row h3" : ".tier-name")].map(
          (node) => node.textContent,
        ),
      ).toEqual(["みかん"]);
      await click(root, controller, `.tabs [data-view="${view}"]`);
      if (view === "ranking") expect(root.querySelector(".rank-number")?.textContent).toBe("1");
      else
        expect(
          root.querySelector(".tier-card")?.closest(".tier-row")?.querySelector(".tier-label")
            ?.textContent,
        ).toBe("B");
      await click(root, controller, filter(3));
      expect(pressed()).toEqual(["4"]);
      expect(names()).toEqual(["りんご", "みかん"]);
      await click(root, controller, filter(4));
      expect(pressed()).toEqual([]);
      expect(names()).toEqual(["りんご", "みかん", "レモン", "ぶどう"]);
      if (view === "ranking")
        expect([...root.querySelectorAll(".rank-number")].map((node) => node.textContent)).toEqual([
          "1",
          "2",
          "3",
          "4",
        ]);
      await click(root, controller, filter(5));
      expect(names()).toEqual([]);
      expect(root.textContent).toContain("選択したタグをすべて持つ項目はありません。");
      expect(root.querySelectorAll('.tag-filter button[data-action="toggle-tag"]')).toHaveLength(3);
      await click(root, controller, filter(5));
      expect(names()).toEqual(["りんご", "みかん", "レモン", "ぶどう"]);
    },
  );

  it.each(["ranking", "tier"] as const)(
    "disables tag filtering while a list operation is pending in %s",
    async (view) => {
      const { root, controller, api, state } = setup();
      state.tags = [
        { id: 3, listId: 1, name: "甘い" },
        { id: 4, listId: 1, name: "赤い" },
      ];
      await controller.initialize();
      await controller.navigate(view);
      await click(root, controller, '.tag-filter [data-action="toggle-tag"][data-id="3"]');
      let finish!: (value: ListState) => void;
      api.getList.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const loading = controller.selectList(state.id);
      const filters = [
        ...root.querySelectorAll<HTMLButtonElement>('.tag-filter button[data-action="toggle-tag"]'),
      ];
      expect(filters).toHaveLength(2);
      expect(filters.every((entry) => entry.disabled)).toBe(true);
      for (const entry of filters) entry.click();
      expect(controller.state.selectedTagIds).toEqual([3]);
      finish(state);
      await loading;
    },
  );

  it.each(["ranking", "tier"] as const)(
    "keeps filters current after tag rename, item assignment, and tag deletion in %s",
    async (view) => {
      const { root, controller, api, state } = setup();
      const initial: ListState = {
        ...state,
        tags: [
          { id: 3, listId: 1, name: "甘い" },
          { id: 4, listId: 1, name: "赤い" },
        ],
        items: state.items.map((item, index) => ({ ...item, tagIds: index ? [3, 4] : [3] })),
      };
      api.getList.mockResolvedValue(initial);
      await controller.initialize();
      await controller.navigate(view);
      const filter = (id: number) => `.tag-filter [data-action="toggle-tag"][data-id="${id}"]`;
      const names = () =>
        [...root.querySelectorAll(view === "ranking" ? ".rank-row h3" : ".tier-name")].map(
          (node) => node.textContent,
        );
      await click(root, controller, filter(3));
      await click(root, controller, filter(4));
      expect(names()).toEqual(["みかん"]);
      await controller.navigate("items");
      await controller.openModal({ kind: "tags" });
      controller.editTag(3);
      controller.state.tagDraft = "甘い果物";
      const renamed = {
        ...initial,
        tags: initial.tags.map((tag) => (tag.id === 3 ? { ...tag, name: "甘い果物" } : tag)),
      };
      api.renameTag.mockResolvedValueOnce(renamed);
      await controller.saveTag();
      controller.closeModal();
      await controller.navigate(view);
      expect(button(root, filter(3)).textContent).toBe("甘い果物");
      expect(button(root, filter(3)).getAttribute("aria-pressed")).toBe("true");
      expect(button(root, filter(4)).getAttribute("aria-pressed")).toBe("true");
      expect(names()).toEqual(["みかん"]);
      await controller.navigate("items");
      await controller.openModal({ kind: "tags", itemId: 10 });
      const assigned = {
        ...renamed,
        items: renamed.items.map((item) => ({ ...item, tagIds: [3, 4] })),
      };
      api.setItemTag.mockResolvedValueOnce(assigned);
      await controller.toggleItemTag(4, true);
      controller.closeModal();
      await controller.navigate(view);
      expect(names()).toEqual(["りんご", "みかん"]);
      await controller.navigate("items");
      await controller.openModal({ kind: "tags" });
      api.deleteTag.mockResolvedValueOnce({
        ...assigned,
        tags: assigned.tags.filter((tag) => tag.id !== 3),
        items: assigned.items.map((item) => ({ ...item, tagIds: [4] })),
      });
      await controller.confirmTagDelete(3);
      controller.closeModal();
      await controller.navigate(view);
      expect(root.querySelector(filter(3))).toBeNull();
      expect(button(root, filter(4)).getAttribute("aria-pressed")).toBe("true");
      expect(controller.state.selectedTagIds).toEqual([4]);
      expect(names()).toEqual(["りんご", "みかん"]);
    },
  );

  it.each(["tag name", "checkbox"] as const)(
    "toggles only the matching item tag through its %s",
    async (target) => {
      const { root, controller, api, state } = setup();
      state.tags = [
        { id: 1, listId: 1, name: "甘い" },
        { id: 2, listId: 1, name: '<赤い "タグ" &>' },
      ];
      api.setItemTag.mockImplementation(async (_listId, itemId, tagId, assigned) => {
        const item = state.items.find((entry) => entry.id === itemId)!;
        item.tagIds = assigned ? [...item.tagIds, tagId] : item.tagIds.filter((id) => id !== tagId);
        return state;
      });
      await controller.initialize();
      await click(root, controller, '[data-action="tags"][data-id="10"]');

      for (const assigned of [true, false]) {
        const checkbox = root.querySelector<HTMLInputElement>('[data-tag-id="2"]');
        if (!checkbox) throw new Error("Missing tag checkbox");
        const name = checkbox
          .closest(".tag-editor-row")
          ?.querySelector<HTMLElement>(".tag-editor-name");
        if (!name) throw new Error("Missing tag name");
        expect(name.textContent).toContain(state.tags[1]!.name);
        (target === "tag name" ? name : checkbox).click();
        await settle(controller);
        expect(api.setItemTag).toHaveBeenLastCalledWith(1, 10, 2, assigned);
        expect(root.querySelector<HTMLInputElement>('[data-tag-id="2"]')?.checked).toBe(assigned);
        expect(root.querySelector<HTMLInputElement>('[data-tag-id="1"]')?.checked).toBe(false);
        expect(state.items[1]!.tagIds).toEqual([]);
      }
      expect(api.setItemTag).toHaveBeenCalledTimes(2);
    },
  );

  it("does not toggle item tags through their names while saving", async () => {
    const { root, controller, api, state } = setup();
    state.tags = [
      { id: 1, listId: 1, name: "甘い" },
      { id: 2, listId: 1, name: "赤い" },
    ];
    let finish: () => void = () => {};
    api.setItemTag.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(state);
        }),
    );
    await controller.initialize();
    await click(root, controller, '[data-action="tags"][data-id="10"]');
    const checkbox = root.querySelector<HTMLInputElement>('[data-tag-id="1"]');
    if (!checkbox) throw new Error("Missing tag checkbox");
    checkbox.click();
    try {
      expect(controller.state.busy).toBe(true);
      const other = root.querySelector<HTMLInputElement>('[data-tag-id="2"]');
      expect(other?.disabled).toBe(true);
      other?.closest(".tag-editor-row")?.querySelector<HTMLElement>(".tag-editor-name")?.click();
      expect(api.setItemTag).toHaveBeenCalledExactlyOnceWith(1, 10, 1, true);
    } finally {
      finish();
      await settle(controller);
    }
  });

  it("creates from item tags, changes assignment, and manages rename and deletion from the items screen", async () => {
    const { root, controller, api, state } = setup();
    api.createTag.mockImplementation(async (_listId, name, itemId) => {
      const id = state.tags.length + 1;
      state.tags.push({ id, listId: 1, name });
      if (itemId !== undefined) state.items.find((item) => item.id === itemId)?.tagIds.push(id);
      return state;
    });
    api.renameTag.mockImplementation(async (_listId, tagId, name) => {
      state.tags.find((tag) => tag.id === tagId)!.name = name;
      return state;
    });
    api.deleteTag.mockImplementation(async (_listId, tagId) => {
      state.tags = state.tags.filter((tag) => tag.id !== tagId);
      state.items.forEach((item) => {
        item.tagIds = item.tagIds.filter((id) => id !== tagId);
      });
      return state;
    });
    api.setItemTag.mockImplementation(async (_listId, itemId, tagId, assigned) => {
      const item = state.items.find((entry) => entry.id === itemId)!;
      item.tagIds = assigned
        ? [...new Set([...item.tagIds, tagId])]
        : item.tagIds.filter((id) => id !== tagId);
      return state;
    });
    await controller.initialize();
    const opener = button(root, '[data-action="tags"][data-id="10"]');
    opener.focus();
    await click(root, controller, '[data-action="tags"][data-id="10"]');
    const name = root.querySelector<HTMLInputElement>("#tag-name");
    if (!name) throw new Error("Missing tag name field");
    const limit = root.querySelector<HTMLElement>("#tag-name-limit");
    expect(name.getAttribute("aria-describedby")).toBe(limit?.id);
    expect(limit?.textContent).toContain("30文字以内");
    name.value = "甘い";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>('[data-form="save-tag"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
    expect(api.createTag).toHaveBeenCalledExactlyOnceWith(1, "甘い", 10);
    expect(root.querySelector<HTMLInputElement>('[data-tag-id="1"]')?.checked).toBe(true);
    await click(root, controller, '[data-action="edit-tag"][data-id="1"]');
    expect(root.querySelector<HTMLInputElement>("#tag-name")?.value).toBe("甘い");
    await click(root, controller, '[data-action="cancel-tag-edit"]');
    await click(root, controller, '[data-action="delete-tag"][data-id="1"]');
    expect(button(promptDialog(), ".gui-danger").textContent).toBe("削除する");
    await click(promptDialog(), controller, ".gui-actions button:first-child");
    const checkbox = root.querySelector<HTMLInputElement>('[data-tag-id="1"]');
    if (!checkbox) throw new Error("Missing tag checkbox");
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await settle(controller);
    expect(api.setItemTag).toHaveBeenCalledExactlyOnceWith(1, 10, 1, false);
    await click(root, controller, '[data-action="close-modal"]');
    expect(document.activeElement).toBe(button(root, '[data-action="tags"][data-id="10"]'));
    expect(root.querySelector(".tag-summary")?.textContent).toContain("甘い 0 件");
    await click(root, controller, '[data-action="manage-tags"]');
    await click(root, controller, '[data-action="edit-tag"][data-id="1"]');
    const rename = root.querySelector<HTMLInputElement>("#tag-name");
    if (!rename) throw new Error("Missing rename field");
    rename.value = "赤い";
    rename.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>('[data-form="save-tag"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
    expect(api.renameTag).toHaveBeenCalledExactlyOnceWith(1, 1, "赤い");
    await click(root, controller, '[data-action="delete-tag"][data-id="1"]');
    expect(api.deleteTag).not.toHaveBeenCalled();
    expect(promptDialog().textContent).toContain("項目からも外れます");
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.deleteTag).toHaveBeenCalledExactlyOnceWith(1, 1);
    expect(root.textContent).toContain("タグはまだありません。");
  });

  it("keeps a tag deletion above the same editor when a connection test finishes", async () => {
    const { root, controller, api, state } = setup();
    state.tags = [{ id: 1, listId: 1, name: "甘い" }];
    await controller.initialize();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    let finish!: () => void;
    api.testSearchConnection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = controller.testSearchConnection("brave");
    controller.closeSettings();
    await click(root, controller, '[data-action="manage-tags"]');
    await click(root, controller, '[data-action="edit-tag"]');
    const editor = root.querySelector("dialog")!;
    const input = editor.querySelector<HTMLInputElement>("#tag-name")!;
    input.value = "入力中";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click(root, controller, '[data-action="delete-tag"]');
    const confirmation = promptDialog();
    finish();
    await pending;
    expect(root.querySelector("dialog")).toBe(editor);
    expect(promptDialog()).toBe(confirmation);
    await escapePrompt(confirmation);
    expect(controller.state.tagEditingId).toBe(1);
    expect(input.value).toBe("入力中");
    expect(api.deleteTag).not.toHaveBeenCalled();
  });

  it.each(["item", "management"] as const)(
    "keeps long existing tags in the %s deletion confirmation and returns focus on cancellation",
    async (entry) => {
      const { root, controller, state } = setup();
      const longTagName = `https://example.com/${"long-segment".repeat(8)}`;
      state.tags = [{ id: 1, listId: 1, name: longTagName }];
      await controller.initialize();
      await click(
        root,
        controller,
        entry === "item" ? '[data-action="tags"][data-id="10"]' : '[data-action="manage-tags"]',
      );
      const deleteButton = button(root, '[data-action="delete-tag"][data-id="1"]');
      deleteButton.focus();
      deleteButton.click();
      expect(promptDialog().textContent).toContain(longTagName);
      expect(button(promptDialog(), ".gui-actions button:first-child").textContent).toBe(
        "キャンセル",
      );
      await escapePrompt(promptDialog());
      expect(root.querySelector("dialog[open]")).not.toBeNull();
      expect(document.activeElement).toBe(button(root, '[data-action="delete-tag"][data-id="1"]'));
    },
  );

  it.each(["item", "management"] as const)(
    "focuses the %s tag rename field and returns to its rename button on cancellation",
    async (entry) => {
      const { root, controller, api, state } = setup();
      state.tags = [{ id: 1, listId: 1, name: "甘い" }];
      await controller.initialize();
      await click(
        root,
        controller,
        entry === "item" ? '[data-action="tags"][data-id="10"]' : '[data-action="manage-tags"]',
      );
      const editor = root.querySelector<HTMLElement>(".tag-editor-list");
      if (!editor) throw new Error("Missing tag editor");
      editor.scrollTop = 300;
      const renameButton = button(root, '[data-action="edit-tag"][data-id="1"]');
      renameButton.focus({ preventScroll: true });
      renameButton.click();
      expect(document.activeElement).toBe(root.querySelector("#tag-name"));
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.scrollTop).toBe(300);
      button(root, '[data-action="cancel-tag-edit"]').click();
      expect(document.activeElement).toBe(button(root, '[data-action="edit-tag"][data-id="1"]'));
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.scrollTop).toBe(300);
      expect(api.renameTag).not.toHaveBeenCalled();
    },
  );

  it.each(["item", "management"] as const)(
    "names each %s tag action for its own tag",
    async (entry) => {
      const { root, controller, state } = setup();
      const hostileName = '<赤い "タグ" &>';
      state.tags = [
        { id: 1, listId: 1, name: "甘い" },
        { id: 2, listId: 1, name: hostileName },
      ];
      await controller.initialize();
      await click(
        root,
        controller,
        entry === "item" ? '[data-action="tags"][data-id="10"]' : '[data-action="manage-tags"]',
      );
      for (const [id, name] of [
        [1, "甘い"],
        [2, hostileName],
      ] as const) {
        const rename = button(root, `[data-action="edit-tag"][data-id="${id}"]`);
        const remove = button(root, `[data-action="delete-tag"][data-id="${id}"]`);
        expect(rename.getAttribute("aria-label")).toBe(`${name} の名前を変更`);
        expect(remove.getAttribute("aria-label")).toBe(`${name} を削除`);
        expect(rename.textContent).toBe("名前");
        expect(remove.textContent).toBe("削除");
      }
      expect(root.querySelector(".tag-editor-list img, .tag-editor-list [onerror]")).toBeNull();
    },
  );

  it.each(["scrollTop", "scrollLeft"] as const)(
    "preserves tag editor %s through assignment, editing, and deletion prompts",
    async (axis) => {
      const { root, controller, api, state } = setup();
      state.tags = Array.from({ length: 20 }, (_, index) => ({
        id: index + 1,
        listId: 1,
        name: `タグ ${index + 1}`,
      }));
      await controller.initialize();
      await click(root, controller, '[data-action="tags"][data-id="10"]');
      let finish: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      api.setItemTag.mockImplementationOnce(async () => {
        await pending;
        state.items[0]!.tagIds = [15];
        return state;
      });
      const editor = root.querySelector<HTMLElement>(".tag-editor-list");
      const checkbox = root.querySelector<HTMLInputElement>('[data-tag-id="15"]');
      if (!editor || !checkbox) throw new Error("Missing tag editor");
      editor[axis] = 500;
      checkbox.focus({ preventScroll: true });
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
      expect(controller.state.busy).toBe(true);
      const busyEditor = root.querySelector<HTMLElement>(".tag-editor-list");
      expect(busyEditor).not.toBe(editor);
      expect(busyEditor?.[axis]).toBe(500);
      if (!busyEditor) throw new Error("Missing busy tag editor");
      busyEditor[axis] = 650;
      finish();
      await settle(controller);
      const completedEditor = root.querySelector<HTMLElement>(".tag-editor-list");
      expect(completedEditor?.[axis]).toBe(650);
      expect(document.activeElement).toBe(root.querySelector('[data-tag-id="15"]'));
      await click(root, controller, '[data-action="edit-tag"][data-id="15"]');
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.[axis]).toBe(650);
      api.renameTag.mockImplementationOnce(async (_listId, tagId, name) => {
        state.tags.find((tag) => tag.id === tagId)!.name = name;
        return state;
      });
      const name = root.querySelector<HTMLInputElement>("#tag-name");
      if (!name) throw new Error("Missing tag name field");
      name.value = "変更したタグ";
      name.dispatchEvent(new Event("input", { bubbles: true }));
      root
        .querySelector<HTMLFormElement>('[data-form="save-tag"]')
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await settle(controller);
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.[axis]).toBe(650);
      await click(root, controller, '[data-action="delete-tag"][data-id="16"]');
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.[axis]).toBe(650);
      await click(promptDialog(), controller, ".gui-actions button:first-child");
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.[axis]).toBe(650);
      api.deleteTag.mockImplementationOnce(async (_listId, tagId) => {
        state.tags = state.tags.filter((tag) => tag.id !== tagId);
        return state;
      });
      await click(root, controller, '[data-action="delete-tag"][data-id="16"]');
      await click(promptDialog(), controller, ".gui-danger");
      expect(root.querySelector<HTMLElement>(".tag-editor-list")?.[axis]).toBe(650);
    },
  );
});

describe("undo answer controls", () => {
  const undoSelector = '[data-action="undo-answer"]';

  it("disables undo before answering and while the displayed pair is being replaced", async () => {
    const { root, controller, api, pair } = setup();
    await controller.initialize();
    expect(root.querySelector(undoSelector)).toBeNull();
    await click(root, controller, '[data-view="compare"]');
    expect(button(root, undoSelector).disabled).toBe(true);
    let finish!: (value: PairProposal) => void;
    api.nextPair.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = controller.startComparison();
    await vi.waitFor(() => expect(api.nextPair).toHaveBeenCalledTimes(2));
    expect(root.querySelectorAll(".pair-card")).toHaveLength(2);
    expect(button(root, undoSelector).disabled).toBe(true);
    button(root, undoSelector).click();
    expect(api.undoAnswer).not.toHaveBeenCalled();
    finish(pair);
    await pending;
    await settle(controller);
    expect(button(root, undoSelector).disabled).toBe(true);
  });

  it("hides undo outside active comparison and preserves it when returning to the pair", async () => {
    const { root, controller, api, state, pair } = setup();
    await controller.initialize();
    expect(root.querySelector(undoSelector)).toBeNull();
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="equal"]');
    const saved = controller.state.active!;
    api.getList.mockResolvedValue(saved);
    api.resumeList.mockResolvedValue(saved);

    for (const view of ["ranking", "items", "tier", "ranking"]) {
      await click(root, controller, `.tabs [data-view="${view}"]`);
      expect(root.querySelector(undoSelector)).toBeNull();
      expect(controller.state.canUndoAnswer).toBe(true);
      await click(root, controller, '.tabs [data-view="compare"]');
      expect(root.querySelectorAll("[data-answer]")).toHaveLength(5);
      expect(button(root, undoSelector).disabled).toBe(false);
    }

    const restored = { ...state, revision: saved.revision + 1 };
    api.undoAnswer.mockResolvedValue(restored);
    await click(root, controller, undoSelector);
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(state.id, saved.revision);
    expect(controller.state.pair).toEqual({ ...pair, revision: restored.revision });
    expect(button(root, undoSelector).disabled).toBe(true);
  });

  it("disables undo and answers during a pending undo, consumes once, and permits keyboard reanswer", async () => {
    const { root, controller, api, state, pair } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="a_weak"]');
    expect(button(root, undoSelector).disabled).toBe(false);
    const restored = { ...state, revision: state.revision + 2 };
    let finish!: (value: ListState) => void;
    api.undoAnswer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    button(root, undoSelector).focus();
    button(root, undoSelector).click();
    expect(button(root, undoSelector).disabled).toBe(true);
    expect(button(root, '[data-answer="equal"]').disabled).toBe(true);
    button(root, undoSelector).click();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(state.id, state.revision + 1);
    expect(api.answer).toHaveBeenCalledTimes(1);
    finish(restored);
    await settle(controller);
    expect(button(root, undoSelector).disabled).toBe(true);
    expect(controller.state.active).toEqual(restored);
    expect(controller.state.pair).toEqual({ ...pair, revision: restored.revision });
    expect(root.querySelector(".page-header")?.textContent).toContain("0 回の比較");
    expect(root.querySelector(".list-link")?.textContent).toContain("0 回比較");
    button(root, undoSelector).click();
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
    const focus = document.activeElement;
    expect(focus instanceof HTMLElement && root.contains(focus)).toBe(true);
    if (!focus) throw new Error("Missing keyboard focus after undo");
    const reanswered = { ...state, revision: restored.revision + 1, comparisonCount: 1 };
    api.answer.mockResolvedValueOnce(reanswered);
    api.nextPair.mockResolvedValue({ ...pair, revision: reanswered.revision });
    focus.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    await settle(controller);
    expect(api.answer).toHaveBeenNthCalledWith(
      2,
      { ...pair, revision: restored.revision },
      "a_strong",
    );
    expect(controller.state.active).toEqual(reanswered);
    expect(button(root, undoSelector).disabled).toBe(false);
  });

  it.each(["held", "next pair failed"] as const)(
    "hides undo until a pair is displayed again after the comparison is %s",
    async (reason) => {
      const { root, controller, api, state, pair } = setup();
      await controller.initialize();
      await click(root, controller, '[data-view="compare"]');
      if (reason === "next pair failed")
        api.nextPair.mockRejectedValueOnce("候補を読み込めません。");
      await click(root, controller, '[data-answer="equal"]');
      if (reason === "held") {
        api.nextPair.mockResolvedValueOnce(null);
        await click(root, controller, '[data-action="skip-comparison"]');
        expect(root.textContent).toContain("比較できるペアをすべて保留しました");
      } else
        expect(root.querySelector('[role="alert"]')?.textContent).toContain(
          "候補を読み込めません。",
        );
      expect(controller.state.pair).toBeNull();
      expect(root.querySelector(undoSelector)).toBeNull();
      expect(controller.state.canUndoAnswer).toBe(true);
      const saved = controller.state.active!;
      api.getList.mockResolvedValue(saved);
      api.resumeList.mockResolvedValue(saved);
      api.nextPair.mockResolvedValue({ ...pair, revision: saved.revision });
      await click(
        root,
        controller,
        reason === "held"
          ? '[data-action="resume-skipped-comparisons"]'
          : '[data-action="continue-comparison"]',
      );
      expect(button(root, undoSelector).disabled).toBe(false);
      const restored = { ...state, revision: saved.revision + 1 };
      api.undoAnswer.mockResolvedValue(restored);
      await click(root, controller, undoSelector);
      expect(root.querySelectorAll("[data-answer]")).toHaveLength(5);
      expect(controller.state.pair).toEqual({ ...pair, revision: restored.revision });
      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(button(root, undoSelector).disabled).toBe(true);
    },
  );

  it("hides undo after convergence, including the comparison restart screen", async () => {
    const { root, controller, api, state, pair } = setup();
    const initial: ListState = {
      ...state,
      comparisonCount: 20,
      comparisonWindow: [1, 21],
      tags: [{ id: 1, listId: state.id, name: "果物" }],
      items: state.items.map((item) => ({
        ...item,
        image: { path: `/images/${item.id}.png`, sourceUrl: null },
        tagIds: [1],
        comparisonCount: 20,
      })),
      convergence: { ...state.convergence, observedAnswers: 20 },
    };
    const currentPair = { ...pair, a: initial.items[1]!, b: initial.items[0]! };
    const saved: ListState = {
      ...initial,
      revision: initial.revision + 1,
      comparisonCount: 21,
      comparisonWindow: [2, 22],
      items: initial.items.map((item) => ({
        ...item,
        rating: { mu: 30, sigma: 2 },
        comparisonCount: 21,
      })),
      convergence: { ...initial.convergence, converged: true, maxSigma: 2 },
    };
    api.getList.mockResolvedValue(initial);
    api.resumeList.mockResolvedValue(initial);
    api.nextPair.mockResolvedValue(currentPair);
    api.answer.mockResolvedValue(saved);
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="a_strong"]');
    expect(controller.state.view).toBe("ranking");
    expect(root.querySelector(".converged-banner")).not.toBeNull();
    expect(root.querySelector(undoSelector)).toBeNull();
    api.resumeList.mockClear();
    for (const view of ["tier", "items", "compare", "ranking"]) {
      await click(root, controller, `.tabs [data-view="${view}"]`);
      expect(root.querySelector(undoSelector)).toBeNull();
      expect(controller.state.active).toEqual(saved);
    }
    expect(api.resumeList).not.toHaveBeenCalled();
    expect(api.undoAnswer).not.toHaveBeenCalled();
    expect(root.querySelector(".tag-filter")?.textContent).toContain("果物");
    expect(root.querySelectorAll(".ranking-list img")).toHaveLength(2);
    expect(root.querySelector(".page-header")?.textContent).toContain("21 回の比較");
  });

  it("explicit continuation shows a disabled undo control with the new pair", async () => {
    const { root, controller, api, state, pair } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    const saved = {
      ...state,
      revision: state.revision + 1,
      comparisonCount: 1,
      convergence: { ...state.convergence, converged: true },
    };
    api.answer.mockResolvedValue(saved);
    await click(root, controller, '[data-answer="equal"]');
    expect(root.querySelector(undoSelector)).toBeNull();
    const resumed = {
      ...saved,
      revision: saved.revision + 1,
      comparisonWindow: [100, 100] as [number, number],
      convergence: { ...saved.convergence, converged: false },
    };
    api.resumeList.mockResolvedValue(resumed);
    api.nextPair.mockResolvedValue({ ...pair, revision: resumed.revision });
    await click(root, controller, '.tabs [data-view="compare"]');
    await click(root, controller, '[data-action="continue-comparison"]');
    expect(controller.state.active).toEqual(resumed);
    expect(root.querySelector(".converged-banner")).toBeNull();
    expect(button(root, undoSelector).disabled).toBe(true);
    button(root, undoSelector).click();
    expect(api.undoAnswer).not.toHaveBeenCalled();
  });

  it("shows a retryable undo error without changing the displayed comparison", async () => {
    const { root, controller, api, state, pair } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="compare"]');
    await click(root, controller, '[data-answer="equal"]');
    const before = controller.state.active;
    const next = controller.state.pair;
    api.undoAnswer.mockRejectedValueOnce("保存できません。");
    await click(root, controller, undoSelector);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("保存できません。");
    expect(controller.state.active).toEqual(before);
    expect(controller.state.pair).toEqual(next);
    expect(button(root, undoSelector).disabled).toBe(false);
    const restored = { ...state, revision: state.revision + 2 };
    api.undoAnswer.mockResolvedValue(restored);
    await click(root, controller, undoSelector);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(controller.state.pair).toEqual({ ...pair, revision: restored.revision });
    expect(api.undoAnswer).toHaveBeenCalledTimes(2);
  });
});

function loadStyles(): void {
  const style = document.createElement("style");
  style.textContent = ["src/styles.css", "src/lib/tauri-gui.css"]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  document.body.append(style);
}

describe("OpenAI search interactions", () => {
  function input(root: HTMLElement, selector: string, value: string): HTMLInputElement {
    const field = root.querySelector<HTMLInputElement>(selector);
    if (!field) throw new Error(`Missing input: ${selector}`);
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return field;
  }
  function select(root: HTMLElement, selector: string, value: string): void {
    const field = root.querySelector<HTMLSelectElement>(selector);
    if (!field) throw new Error(`Missing select: ${selector}`);
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  async function submit(
    root: HTMLElement,
    controller: AppController,
    selector: string,
  ): Promise<void> {
    const form = root.querySelector(selector);
    if (!(form instanceof HTMLFormElement)) throw new Error(`Missing form: ${selector}`);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
  }

  const fetchModels = '[data-action="refresh-openai-models"]';
  const modelSelector = (root: HTMLElement) =>
    root.querySelector<HTMLSelectElement>("select#openaiModel")!;
  function authenticated(mode: "api" | "chatgpt") {
    return {
      ...openAiSettings,
      openaiConfigured: true,
      openaiAuthMode: mode,
      braveConfigured: false,
      defaultProvider: "openai" as const,
      chatgptConnected: mode === "chatgpt",
      chatgptSharing: mode === "chatgpt",
      chatgptActiveProfile: mode === "chatgpt" ? "profile-a" : null,
      chatgptAccount: mode === "chatgpt" ? "example@domain.test" : null,
    };
  }

  it.each(["API", "ChatGPT"] as const)(
    "keeps the current comparison after closing %s settings with Escape",
    async (method) => {
      const { root, api, controller, pair } = setup();
      await controller.initialize();
      await controller.navigate("compare");
      await click(root, controller, '[data-view="settings"]');
      if (method === "ChatGPT") {
        api.searchSettings.mockResolvedValueOnce(authenticated("chatgpt"));
        select(root, "#openai-auth-mode", "chatgpt");
        await controller.flushSettings();
      }
      const dialog = root.querySelector<HTMLDialogElement>("dialog.gui-settings")!;
      // happy-dom does not implement requestClose. Reproduce the native Escape sequence.
      if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
      await vi.waitFor(() => expect(controller.state.view).toBe("compare"));
      expect(controller.state.pair).toEqual(pair);
      expect(api.nextPair).toHaveBeenCalledOnce();
      expect(root.querySelector("dialog.gui-settings")).toBeNull();
    },
  );

  it.each(["api", "chatgpt"] as const)(
    "shows the standard disabled cursor for an unsaved %s mode and recovers after saving or reverting",
    async (savedMode) => {
      loadStyles();
      const { root, controller, api } = setup();
      await controller.initialize();
      api.searchSettings.mockResolvedValueOnce(authenticated(savedMode));
      await click(root, controller, '[data-view="settings"]');
      const selector = '[data-action="refresh-openai-models"]';
      const cursor = () => getComputedStyle(button(root, selector)).cursor;
      expect(cursor()).toBe("pointer");

      const changedMode = savedMode === "api" ? "chatgpt" : "api";
      select(root, "#openai-auth-mode", changedMode);
      expect(controller.state.busy).toBe(false);
      expect(button(root, selector).disabled).toBe(true);
      expect(cursor()).toBe("default");
      button(root, selector).click();
      expect(api.openAiModels).not.toHaveBeenCalled();

      api.searchSettings.mockResolvedValue(authenticated(savedMode));
      select(root, "#openai-auth-mode", savedMode);
      await controller.flushSettings();
      expect(button(root, selector).disabled).toBe(false);
      expect(cursor()).toBe("pointer");
      api.searchSettings.mockResolvedValue(authenticated(changedMode));
      select(root, "#openai-auth-mode", changedMode);
      await controller.flushSettings();
      expect(button(root, selector).disabled).toBe(false);
      expect(cursor()).toBe("pointer");
      await click(root, controller, selector);
      expect(api.openAiModels).toHaveBeenCalledOnce();
    },
  );

  it.each(["success", "error"] as const)(
    "shows a wait cursor only during model refresh, then permits return and retry after %s",
    async (outcome) => {
      loadStyles();
      const { root, controller, api } = setup();
      await controller.initialize();
      api.searchSettings.mockResolvedValue(authenticated("api"));
      await click(root, controller, '[data-view="settings"]');
      let finish = () => {};
      api.openAiModels.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (outcome === "success") resolve(["listed-model"]);
              else reject(new Error("model request failed"));
            };
          }),
      );
      const selector = '[data-action="refresh-openai-models"]';
      button(root, selector).click();
      expect(controller.state.busy).toBe(true);
      expect(button(root, selector).disabled).toBe(true);
      expect(getComputedStyle(button(root, selector)).cursor).toBe("wait");
      button(root, selector).click();
      expect(api.openAiModels).toHaveBeenCalledOnce();
      finish();
      await settle(controller);
      expect(button(root, selector).disabled).toBe(false);
      expect(getComputedStyle(button(root, selector)).cursor).toBe("pointer");
      expect(root.textContent?.includes("model request failed")).toBe(outcome === "error");

      await click(root, controller, '[data-action="select-list"][data-id="1"]');
      await click(root, controller, '[data-view="settings"]');
      api.openAiModels.mockResolvedValueOnce(["retry-model"]);
      api.searchSettings.mockResolvedValueOnce({
        ...authenticated("api"),
        openaiModels: ["retry-model"],
        openaiCatalogId: "retry",
      });
      await click(root, controller, selector);
      expect(api.openAiModels).toHaveBeenCalledTimes(2);
      expect([...modelSelector(root).options].map((o) => o.value)).toContain("retry-model");
      expect(getComputedStyle(button(root, selector)).cursor).toBe("pointer");
    },
  );

  it.each(["api", "chatgpt"] as const)(
    "shows an empty %s catalog without selecting or testing another model",
    async (mode) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockResolvedValueOnce({ ...authenticated(mode), ...catalog });
      await controller.initialize();
      await click(root, controller, '[data-view="settings"]');
      expect(modelSelector(root).value).toBe("saved-model");
      api.openAiModels.mockResolvedValueOnce([]);
      api.searchSettings.mockResolvedValueOnce({
        ...authenticated(mode),
        openaiCatalogId: "empty",
      });
      await click(root, controller, fetchModels);
      expect(modelSelector(root).disabled).toBe(true);
      expect(modelSelector(root).value).toBe("");
      expect(modelSelector(root).textContent).toContain("選択できるモデルがありません");
      expect(button(root, fetchModels).disabled).toBe(false);
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      expect(api.testSearchConnection).not.toHaveBeenCalled();
    },
  );

  it.each(["api", "chatgpt"] as const)(
    "only allows %s model selection after fetching a catalog and keeps it on a failed refresh",
    async (mode) => {
      const { root, controller, api } = setup();
      api.searchSettings.mockResolvedValueOnce(authenticated(mode));
      await controller.initialize();
      await click(root, controller, '[data-view="settings"]');
      const controls = [
        ...root.querySelectorAll(
          '[data-provider="openai"] select, #openaiKey, [data-action="chatgpt-usage"]',
        ),
      ];
      expect(controls.map((element) => element.id || element.getAttribute("data-action"))).toEqual([
        "openai-auth-mode",
        mode === "api" ? "openaiKey" : "chatgpt-usage",
        "openaiModel",
      ]);
      expect(root.querySelector("input#openaiModel, datalist")).toBeNull();
      expect(modelSelector(root).disabled).toBe(true);
      expect(modelSelector(root).textContent).toContain("モデル一覧を取得してください");
      expect(button(root, fetchModels).textContent).toContain("モデル一覧を取得");
      api.openAiModels.mockRejectedValueOnce(new Error("offline"));
      await click(root, controller, fetchModels);
      expect(modelSelector(root).disabled).toBe(true);
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      api.openAiModels.mockResolvedValueOnce(catalog.openaiModels);
      api.searchSettings.mockResolvedValueOnce({
        ...authenticated(mode),
        ...catalog,
        openaiModel: "",
      });
      await click(root, controller, fetchModels);
      expect(modelSelector(root).disabled).toBe(false);
      expect(modelSelector(root).value).toBe("");
      select(root, "#openaiModel", "replacement-model");
      await controller.flushSettings();
      expect(api.saveOpenAiSettings).toHaveBeenCalledExactlyOnceWith(
        "replacement-model",
        mode,
        "catalog-id",
      );
      api.openAiModels.mockRejectedValueOnce(new Error("offline"));
      await click(root, controller, fetchModels);
      expect(modelSelector(root).value).toBe("replacement-model");
      expect(
        [...modelSelector(root).options].map((option) => option.value).filter(Boolean),
      ).toEqual(catalog.openaiModels);
      expect(api.connectChatGpt).not.toHaveBeenCalled();
      expect(api.setApiKey).not.toHaveBeenCalled();
    },
  );

  it("removes a typed key cleared while still focused after auto-save", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await controller.navigate("settings");
    root.querySelector<HTMLInputElement>("#braveKey")!.focus();
    input(root, "#braveKey", "test-key");
    await controller.flushSettings();
    expect(root.querySelector<HTMLInputElement>("#braveKey")?.value).toBe("test-key");
    input(root, "#braveKey", "");
    await controller.flushSettings();
    expect(api.setApiKey.mock.calls).toEqual([
      ["brave", "test-key"],
      ["brave", ""],
    ]);
  });

  it("saves and removes the OpenAI API key using the existing credential command, without model mutation", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await click(root, controller, '[data-view="settings"]');
    input(root, "#openaiKey", " test-key ");
    await controller.flushSettings();
    expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith("openai", "test-key");
    expect(root.querySelector<HTMLInputElement>("#openaiKey")?.value).toBe("");
    input(root, "#openaiKey", "draft");
    input(root, "#openaiKey", "");
    await controller.flushSettings();
    expect(api.setApiKey).toHaveBeenLastCalledWith("openai", "");
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
    expect(api.searchSettings).toHaveBeenCalledOnce();
  });

  it("connects ChatGPT, opens usage through the account name, then disconnects through its tooltip icon", async () => {
    const { root, controller, api } = setup();
    const settings = {
      ...openAiSettings,
      braveConfigured: false,
      openaiAuthMode: "chatgpt" as const,
      defaultProvider: "brave" as const,
    };
    api.searchSettings.mockResolvedValueOnce(settings);
    await controller.initialize();
    await click(root, controller, '[data-view="settings"]');
    expect(button(root, fetchModels).textContent).toContain("モデル一覧を取得");
    expect(button(root, fetchModels).disabled).toBe(true);
    expect(modelSelector(root).disabled).toBe(true);
    await controller.refreshOpenAiModels();
    expect(api.openAiModels).not.toHaveBeenCalled();
    const connected = {
      ...settings,
      ...catalog,
      openaiConfigured: true,
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptAccount: "person@example.org",
      defaultProvider: "openai" as const,
    };
    api.searchSettings.mockResolvedValue(connected);
    await click(root, controller, '[data-action="connect-chatgpt"]');
    expect(api.connectChatGpt).toHaveBeenCalledExactlyOnceWith(false);
    const usage = root.querySelector<HTMLElement>('[data-action="chatgpt-usage"]')!;
    expect(usage.textContent).toContain("person@example.org");
    expect(root.querySelector("#openaiKey")).toBeNull();
    expect(root.querySelector('#chatgpt-profile, [data-action="new-chatgpt-account"]')).toBeNull();
    const disconnect = button(root, '[data-action="disconnect-chatgpt"]');
    expect(disconnect.getAttribute("aria-label")).toBe("接続を解除");
    expect(disconnect.title).toBe("接続を解除");
    expect(disconnect.querySelector("svg")).not.toBeNull();
    expect(
      [
        ...root.querySelectorAll(
          '[data-action="test-search-connection"][data-provider="openai"],[data-action="disconnect-chatgpt"]',
        ),
      ].at(-1),
    ).toBe(disconnect);
    usage.click();
    await settle(controller);
    expect(api.openChatGptUsage).toHaveBeenCalledOnce();
    api.searchSettings.mockResolvedValue(settings);
    await click(root, controller, '[data-action="disconnect-chatgpt"]');
    expect(api.disconnectChatGpt).toHaveBeenCalledOnce();
    expect(button(root, fetchModels).disabled).toBe(true);
    expect(modelSelector(root).disabled).toBe(true);
    expect(modelSelector(root).value).toBe("");
    expect(button(root, '[data-action="connect-chatgpt"]').textContent).toBe(
      "Continue with ChatGPT",
    );
    expect(api.setApiKey).not.toHaveBeenCalled();
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });

  it("keeps candidates and images while changing the model after failure, then retries with OpenAI explicitly", async () => {
    const { root, controller, api, state } = setup();
    const settings = {
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      openaiModel: "saved-model",
      defaultProvider: "openai" as const,
    };
    api.searchSettings.mockResolvedValue(settings);
    const candidate: ImageCandidate = {
      id: "previous",
      title: "Previous result",
      previewUrl: "data:image/png;base64,AA==",
      sourceUrl: "https://example.org/previous",
    };
    const updatedCandidate = { ...candidate, id: "next", title: "New result" };
    api.searchImages
      .mockResolvedValueOnce([candidate])
      .mockRejectedValueOnce(
        new Error("モデルID saved-model は利用できません。モデルを変更して再試行してください。"),
      )
      .mockResolvedValueOnce([updatedCandidate]);
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    await submit(root, controller, '[data-form="search-images"]');
    await submit(root, controller, '[data-form="search-images"]');
    expect(root.querySelectorAll(".image-result")).toHaveLength(1);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("saved-model");
    expect(controller.state.active).toEqual(state);
    expect(controller.state.provider).toBe("openai");
    expect(controller.state.settings).toEqual(settings);
    const changeModel = root.querySelector<HTMLButtonElement>('dialog [data-view="settings"]');
    if (!changeModel) throw new Error("Missing model settings link");
    changeModel.click();
    await settle(controller);
    select(root, "#openaiModel", "replacement-model");
    await controller.flushSettings();
    expect(controller.availableBulkProviders()).not.toContain("openai");
    await controller.testSearchConnection("openai");
    expect(api.testSearchConnection).toHaveBeenCalledWith("openai", {
      model: "replacement-model",
      authMode: "api",
      profileId: null,
    });
    await click(root, controller, '[data-action="resume-image-search"]');
    expect(root.querySelectorAll(".image-result")).toHaveLength(1);
    expect(controller.state.candidates).toEqual([candidate]);
    expect(root.textContent).toContain("replacement-model");
    await submit(root, controller, '[data-form="search-images"]');
    expect(controller.state.candidates).toEqual([updatedCandidate]);
    expect(api.searchImages.mock.calls).toEqual([
      ["openai", "りんご"],
      ["openai", "りんご"],
      ["openai", "りんご"],
    ]);
    expect(api.saveOpenAiSettings).toHaveBeenCalledExactlyOnceWith(
      "replacement-model",
      "api",
      "catalog-id",
    );
    expect(api.setRemoteImage).not.toHaveBeenCalled();
  });

  it("offers OpenAI alongside Brave for manual and bulk provider selection", async () => {
    const { root, controller, api } = setup();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      defaultProvider: "brave",
    });
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, '[data-action="check-search-settings"]');
    expect(
      [...root.querySelectorAll<HTMLOptionElement>("#search-provider option")].map(
        (option) => option.value,
      ),
    ).toEqual(["brave", "openai"]);
    select(root, "#search-provider", "openai");
    await submit(root, controller, '[data-form="search-images"]');
    expect(api.searchImages).toHaveBeenCalledExactlyOnceWith("openai", "りんご");
    await click(root, controller, '[data-action="close-modal"]');
    await click(root, controller, '[data-action="bulk-images"]');
    expect(
      [...root.querySelectorAll<HTMLOptionElement>("#bulk-provider option")].map(
        (option) => option.value,
      ),
    ).toEqual(["", "brave", "openai"]);
    select(root, "#bulk-provider", "openai");
    await click(root, controller, '[data-action="start-bulk-images"]');
    expect(api.autoRegisterImage.mock.calls).toEqual([
      [1, 10, "openai"],
      [1, 11, "openai"],
    ]);
  });
});

describe("saved ChatGPT account interactions", () => {
  const profiles = [
    { id: "issued-client-a", account: "same@example.org", connected: true, sharing: true },
    { id: "issued-client-b", account: "same@example.org", connected: true, sharing: true },
  ];
  function profileSettings() {
    return {
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      openaiModel: "saved-model",
      openaiAuthMode: "chatgpt" as const,
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptAccount: "same@example.org",
      chatgptProfiles: profiles,
      chatgptActiveProfile: "issued-client-a",
      defaultProvider: "openai" as const,
    };
  }
  it("shows only the active account and its restored model even with several saved profiles", async () => {
    const { root, controller, api } = setup();
    api.searchSettings.mockResolvedValueOnce(profileSettings());
    await controller.initialize();
    await click(root, controller, '[data-view="settings"]');
    expect(root.querySelector('[data-action="chatgpt-usage"]')?.textContent).toContain(
      "same@example.org",
    );
    expect(root.querySelector('#chatgpt-profile, [data-action="new-chatgpt-account"]')).toBeNull();
    expect(root.querySelector<HTMLSelectElement>("#openaiModel")?.value).toBe("saved-model");
    expect(root.textContent).not.toContain("issued-client-");
    expect(api.connectChatGpt).not.toHaveBeenCalled();
    expect(api.openAiModels).not.toHaveBeenCalled();
  });

  it("does not expose a disconnected profile's model or select a connected peer", async () => {
    const { root, controller, api } = setup();
    const saved = profileSettings();
    api.searchSettings.mockResolvedValueOnce(saved).mockResolvedValueOnce({
      ...saved,
      openaiConfigured: false,
      chatgptConnected: false,
      chatgptSharing: false,
      chatgptAccount: null,
      chatgptProfiles: profiles.map((profile) =>
        profile.id === saved.chatgptActiveProfile
          ? { ...profile, connected: false, sharing: false }
          : profile,
      ),
    });
    await controller.initialize();
    await controller.navigate("settings");
    await click(root, controller, '[data-action="disconnect-chatgpt"]');
    expect(root.querySelector<HTMLSelectElement>("#openaiModel")?.disabled).toBe(true);
    expect(root.querySelector("#openaiModel")?.textContent).not.toContain("saved-model");
    expect(api.selectChatGptProfile).not.toHaveBeenCalled();
    expect(api.connectChatGpt).not.toHaveBeenCalled();
  });

  it("preserves healthy provider choices when account status becomes unavailable", async () => {
    const { root, controller, api } = setup();
    api.searchSettings.mockResolvedValueOnce(profileSettings()).mockResolvedValueOnce({
      ...profileSettings(),
      errors: { openai: "account status unavailable" },
    });
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await controller.checkSearchSettings();
    await click(root, controller, 'dialog [data-view="settings"]');
    expect(root.querySelector("#openai-connection")?.textContent).toContain(
      "account status unavailable",
    );
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    await click(root, controller, '[data-action="resume-image-search"]');
    const provider = root.querySelector<HTMLSelectElement>("#search-provider")!;
    provider.value = "brave";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    expect(button(root, '[data-form="search-images"] button[type="submit"]').disabled).toBe(false);
    expect(api.connectChatGpt).not.toHaveBeenCalled();
  });
});

describe("item display filters", () => {
  function query(root: HTMLElement, value: string): HTMLInputElement {
    const input = root.querySelector<HTMLInputElement>("#item-name-query")!;
    input.focus();
    input.value = value;
    input.setSelectionRange(value.length, value.length);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return root.querySelector<HTMLInputElement>("#item-name-query")!;
  }
  function missingOnly(root: HTMLElement): void {
    const input = root.querySelector<HTMLInputElement>("#items-missing-images-only")!;
    input.checked = true;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function names(root: HTMLElement): string[] {
    return [...root.querySelectorAll(".item-row h3")].map((node) => node.textContent!);
  }

  it("combines filters, preserves registration order, distinguishes empty results, and clears", async () => {
    const { root, controller, state, api } = setup();
    state.items[0]!.name = "Apple <red>";
    state.items[1]!.name = "Apple green";
    const imageState = withLocalImage(state);
    imageState.items.reverse();
    api.getList.mockResolvedValue(imageState);
    await controller.initialize();
    expect(names(root)).toEqual(["Apple <red>", "Apple green"]);
    query(root, " APPLE ");
    expect(names(root)).toHaveLength(2);
    missingOnly(root);
    expect(names(root)).toEqual(["Apple green"]);
    query(root, "red");
    expect(names(root)).toEqual([]);
    expect(root.textContent).toContain("条件に一致する項目はありません");
    expect(root.textContent).not.toContain("最初の2項目を追加しましょう");
    query(root, "");
    expect(names(root)).toEqual(["Apple green"]);
    await click(root, controller, '[data-action="clear-item-filters"]');
    expect(names(root)).toEqual(["Apple <red>", "Apple green"]);
    imageState.items = [];
    await controller.selectList(1);
    expect(root.textContent).toContain("最初の2項目を追加しましょう");
  });

  it("keeps the search focused and caret positioned without replacing IME composition", async () => {
    const { root, controller } = setup();
    await controller.initialize();
    const input = query(root, "り");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    input.value = "りん";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    expect(root.querySelector("#item-name-query")).toBe(input);
    expect(controller.state.itemNameQuery).toBe("り");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    expect(controller.state.itemNameQuery).toBe("りん");
    expect(names(root)).toEqual(["りんご"]);
    expect(document.activeElement).toBe(root.querySelector("#item-name-query"));
    expect(root.querySelector<HTMLInputElement>("#item-name-query")!.selectionStart).toBe(2);
  });

  it("uses actual item IDs for rename, image registration, and deletion and reapplies filters", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    query(root, "かん");
    await click(root, controller, '[data-action="rename-item"]');
    expect(controller.state.modal).toEqual({ kind: "rename-item", itemId: 11 });
    controller.state.drafts.name = "バナナ";
    const renamed = {
      ...state,
      items: state.items.map((item) => (item.id === 11 ? { ...item, name: "バナナ" } : item)),
    };
    api.renameItem.mockResolvedValue(renamed);
    await controller.saveName();
    expect(api.renameItem).toHaveBeenCalledWith(1, 11, "バナナ");
    expect(names(root)).toEqual([]);
    query(root, "バナナ");
    missingOnly(root);
    const imaged = {
      ...renamed,
      items: renamed.items.map((item) =>
        item.id === 11 ? { ...item, image: { path: "missing-file.png", sourceUrl: null } } : item,
      ),
    };
    api.setLocalImage.mockResolvedValue(imaged);
    await click(root, controller, '[data-action="image"]');
    await click(root, controller, '[data-action="local-image"]');
    expect(api.setLocalImage).toHaveBeenCalledWith(1, 11);
    expect(names(root)).toEqual([]);
    await click(root, controller, '[data-action="clear-item-filters"]');
    query(root, "バナナ");
    api.deleteItem.mockResolvedValue({ ...renamed, items: [renamed.items[0]!] });
    await click(root, controller, '[data-action="delete-item"]');
    await click(promptDialog(), controller, ".gui-danger");
    expect(api.deleteItem).toHaveBeenCalledWith(1, 11);
    expect(names(root)).toEqual([]);
  });

  it("leaves bulk image targets, comparison, ranking and list data intact and resets on list change", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    query(root, "りん");
    missingOnly(root);
    await click(root, controller, '[data-action="bulk-images"]');
    expect(root.querySelector("dialog")!.textContent).toContain("画像未登録 2 件");
    await click(root, controller, '[data-action="close-modal"]');
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    await controller.navigate("items");
    await click(root, controller, '[data-action="bulk-images"]');
    await click(root, controller, '[data-action="start-bulk-images"]');
    expect(api.autoRegisterImage.mock.calls).toEqual([
      [1, 10, "brave"],
      [1, 11, "brave"],
    ]);
    await click(promptDialog("notice"), controller, ".gui-actions button:first-child");
    await controller.navigate("compare");
    expect(api.nextPair).toHaveBeenCalled();
    expect(root.querySelectorAll(".pair-card")).toHaveLength(2);
    await controller.navigate("ranking");
    expect(root.querySelectorAll(".rank-row")).toHaveLength(2);
    expect(controller.state.active!.items).toHaveLength(2);
    await controller.navigate("items");
    expect(names(root)).toEqual(["りんご"]);
    api.getList.mockResolvedValue({ ...state, id: 2 });
    await controller.selectList(2);
    expect(controller.state.itemNameQuery).toBe("");
    expect(controller.state.itemsMissingImagesOnly).toBe(false);
    expect(names(root)).toHaveLength(2);
  });
});

describe("application language", () => {
  it("switches immediately, preserves data and drafts, retains focus, and persists on remount", async () => {
    const { root, controller, api, state } = setup();
    await controller.initialize();
    controller.state.drafts.items = "入力中の名前";
    await click(root, controller, '[data-view="settings"]');
    const select = root.querySelector<HTMLSelectElement>("#app-language");
    expect(select).not.toBeNull();
    select!.focus();
    select!.value = "en";
    select!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.documentElement.lang).toBe("en");
    expect(root.querySelector("#app-language")).toBe(document.activeElement);
    expect(localStorage.getItem(languageStorageKey)).toBe("en");
    expect(controller.state.drafts.items).toBe("入力中の名前");
    expect(controller.state.active).toEqual(state);
    expect(api.renameList).not.toHaveBeenCalled();
    await click(root, controller, '[data-action="select-list"]');
    expect(root.textContent).toContain("好きな果物");
    expect(root.textContent).toContain("りんご");
    expect(root.textContent).not.toContain("比べたいものを追加");
    root.remove();
    const remounted = setup();
    await remounted.controller.initialize();
    expect(document.documentElement.lang).toBe("en");
    await click(remounted.root, remounted.controller, '[data-view="settings"]');
    const language = remounted.root.querySelector<HTMLSelectElement>("#app-language")!;
    expect(language.value).toBe("en");
    language.value = "ja";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.documentElement.lang).toBe("ja");
    expect(remounted.root.textContent).toContain("マイリスト");
  });

  it("leaves item-filter state and item mutations unchanged in English", async () => {
    localStorage.setItem(languageStorageKey, "en");
    const { root, controller, api } = setup();
    await controller.initialize();
    const query = root.querySelector<HTMLInputElement>("#item-name-query")!;
    query.value = "りんご";
    query.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(controller.state.itemNameQuery).toBe("りんご");
    expect(root.querySelectorAll(".item-row")).toHaveLength(1);
    await click(root, controller, '[data-action="rename-item"][data-id="10"]');
    const name = root.querySelector<HTMLInputElement>('[data-draft="name"]')!;
    name.value = "Apple <script>";
    name.dispatchEvent(new InputEvent("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>('[data-form="save-name"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(controller);
    expect(api.renameItem).toHaveBeenCalledWith(1, 10, "Apple <script>");
    expect(controller.state.itemNameQuery).toBe("りんご");
    expect(root.querySelector("script")).toBeNull();
  });
});

describe("image search connection guidance", () => {
  const check = '[data-form="search-images"] [data-action="check-search-settings"]';
  const search = '[data-form="search-images"] button[type="submit"]';

  it.each(["brave", "openai"] as const)(
    "guides an unchecked %s connection to an explicit check, then search",
    async (provider) => {
      loadStyles();
      const { root, controller, api } = setup();
      const settings = {
        ...openAiSettings,
        verifiedProviders: [provider] as SearchProvider[],
        braveConfigured: provider === "brave",
        ...catalog,
        openaiConfigured: provider === "openai",
        defaultProvider: provider,
      };
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      expect(root.querySelector("#search-provider option[value]:not([value=''])")).toBeNull();
      expect(api.searchSettings).not.toHaveBeenCalled();
      expect(api.searchImages).not.toHaveBeenCalled();
      expect(button(root, check).disabled).toBe(false);
      expect(getComputedStyle(button(root, check)).cursor).toBe("pointer");
      expect(root.querySelector("#image-search-status")?.textContent).toContain(
        "保存済みの設定を読み込んで",
      );
      expect(getComputedStyle(button(root, '[data-action="no-image"]')).cursor).toBe("default");
      let finish!: () => void;
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(settings);
          }),
      );
      button(root, check).focus();
      button(root, check).click();
      expect(controller.state.busy).toBe(true);
      expect(button(root, check).disabled).toBe(true);
      expect(getComputedStyle(button(root, check)).cursor).toBe("wait");
      button(root, check).click();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      finish();
      await settle(controller);
      expect(root.querySelector(check)).toBeNull();
      expect(button(root, search).disabled).toBe(false);
      expect(document.activeElement).toBe(button(root, search));
      expect(getComputedStyle(button(root, search)).cursor).toBe("pointer");
      expect(api.searchImages).not.toHaveBeenCalled();
      let finishSearch!: () => void;
      api.searchImages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSearch = () => resolve([]);
          }),
      );
      button(root, search).click();
      expect(getComputedStyle(button(root, search)).cursor).toBe("wait");
      button(root, search).click();
      expect(api.searchImages).toHaveBeenCalledExactlyOnceWith(provider, "りんご");
      finishSearch();
      await settle(controller);
      expect(getComputedStyle(button(root, search)).cursor).toBe("pointer");
    },
  );

  it("shows setup instructions and the standard disabled cursor after confirming an unset key", async () => {
    loadStyles();
    const { root, controller, api } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, check);
    expect(button(root, search).disabled).toBe(true);
    expect(getComputedStyle(button(root, search)).cursor).toBe("default");
    expect(root.querySelector("#image-search-status")?.textContent).toContain(
      "検索設定でキーや接続を設定",
    );
    expect(api.searchImages).not.toHaveBeenCalled();
    await click(root, controller, 'dialog [data-view="settings"]');
    expect(controller.state.view).toBe("settings");
    await click(root, controller, '[data-action="resume-image-search"]');
    expect(button(root, search).disabled).toBe(true);
    expect(getComputedStyle(button(root, search)).cursor).toBe("default");
  });

  it("keeps a failed connection check actionable and permits an explicit retry", async () => {
    loadStyles();
    const { root, controller, api } = setup();
    api.searchSettings.mockRejectedValueOnce(new Error("access denied"));
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    await click(root, controller, check);
    expect(controller.state.busy).toBe(false);
    expect(root.querySelector("#image-search-status")?.textContent).toContain("access denied");
    expect(button(root, check).disabled).toBe(false);
    expect(getComputedStyle(button(root, check)).cursor).toBe("pointer");
    await click(root, controller, check);
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
    expect(getComputedStyle(button(root, search)).cursor).toBe("default");
    expect(api.searchImages).not.toHaveBeenCalled();
  });

  it.each(["close button", "Escape"] as const)(
    "cancels the connection check with %s and ignores its late result after reopening",
    async (dismissal) => {
      loadStyles();
      const { root, controller, api } = setup();
      let finish!: () => void;
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                ...openAiSettings,
                verifiedProviders: ["brave"] as SearchProvider[],
                braveConfigured: true,
                defaultProvider: "brave",
              });
          }),
      );
      await controller.initialize();
      await click(root, controller, '[data-action="image"][data-id="10"]');
      button(root, check).click();
      if (dismissal === "close button")
        await click(root, controller, '[data-action="close-modal"]');
      else root.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }));
      expect(root.querySelector("dialog")).toBeNull();
      await click(root, controller, '[data-action="image"][data-id="11"]');
      finish();
      await vi.waitFor(() =>
        expect(api.searchSettings.mock.settledResults[0]?.type).toBe("fulfilled"),
      );
      expect(controller.state.settings).toBeNull();
      expect(controller.state.busy).toBe(false);
      expect(getComputedStyle(button(root, check)).cursor).toBe("pointer");
      expect(root.querySelector("dialog")?.textContent).toContain("みかん");
      expect(api.searchImages).not.toHaveBeenCalled();
    },
  );

  it("localizes the unchecked connection action and instructions in English", async () => {
    localStorage.setItem(languageStorageKey, "en");
    const { root, controller } = setup();
    await controller.initialize();
    await click(root, controller, '[data-action="image"][data-id="10"]');
    expect(button(root, check).textContent).toBe("Load settings");
    expect(root.querySelector("#image-search-status")?.textContent).toContain("Before searching");
  });
});

describe("image search connection tests", () => {
  const plug = (provider: SearchProvider) =>
    `[data-action="test-search-connection"][data-provider="${provider}"]`;

  it("autosaves edits without embedding secrets and only marks the failed field", async () => {
    const { root, controller, api } = setup();
    await controller.initialize();
    await controller.navigate("settings");
    for (const provider of ["brave", "openai"] as const) {
      const input = root.querySelector<HTMLInputElement>(`#${provider}Key`)!;
      expect(input.nextElementSibling).toBe(button(root, plug(provider)));
      expect(input.type).toBe("password");
      input.value = `private-${provider}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(root.innerHTML).not.toContain("private-");
    await vi.waitFor(() => expect(api.setApiKey).toHaveBeenCalledTimes(2));
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    api.testSearchConnection.mockRejectedValueOnce(
      new Error("検索サービスの認証に失敗しました。APIキーを確認してください。"),
    );
    button(root, plug("brave")).click();
    await vi.waitFor(() =>
      expect(root.querySelector("#brave-connection")?.textContent).toContain("APIキーを確認"),
    );
    expect(root.querySelector("#openai-connection")?.textContent).toBe("未確認");
    expect(root.querySelector("#braveKey")?.parentElement?.nextElementSibling?.id).toBe(
      "brave-connection",
    );
    expect(root.querySelector("#brave-connection")?.getAttribute("role")).toBe("alert");
    expect(button(root, plug("openai")).disabled).toBe(true);
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      ...catalog,
      openaiConfigured: true,
      braveConfigured: false,
      defaultProvider: "openai",
      openaiModel: "",
    });
    await controller.refreshOpenAiModels();
    controller.editSearchSetting("model", "saved-model");
    await controller.flushSettings();
    button(root, plug("openai")).click();
    await vi.waitFor(() => expect(controller.availableBulkProviders()).toEqual(["openai"]));
    expect(root.querySelector("#openai-connection")?.textContent).toBe("接続できました");
    expect([...root.querySelectorAll('input[aria-invalid="true"]')].map((el) => el.id)).toEqual([
      "braveKey",
    ]);
    await controller.navigate("items");
    await controller.openModal({ kind: "image", itemId: 10 });
    expect(
      [...root.querySelectorAll<HTMLOptionElement>("#search-provider option")].map(
        (option) => option.value,
      ),
    ).toEqual(["openai"]);
    controller.closeModal();
    controller.openBulkImages();
    expect(controller.state.bulkProvider).toBe("openai");
  });

  it("restores only previously tested providers and does not change a failed selection", async () => {
    const { root, controller, api } = setup();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      verifiedProviders: ["brave", "openai"],
      defaultProvider: "brave",
    });
    await controller.initialize();
    await controller.navigate("settings");
    expect(controller.availableBulkProviders()).toEqual(["brave", "openai"]);
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    api.testSearchConnection.mockRejectedValueOnce("response contains private-secret");
    await controller.testSearchConnection("brave");
    expect(root.innerHTML).not.toContain("private-secret");
    expect(root.querySelector("#brave-connection")?.textContent).toContain("疎通テストに失敗");
    await controller.navigate("items");
    await controller.openModal({ kind: "image", itemId: 10 });
    const selector = root.querySelector<HTMLSelectElement>("#search-provider")!;
    expect([...selector.options].map((option) => option.value)).toEqual(["", "openai"]);
    expect(selector.value).toBe("");
    await controller.searchImages();
    expect(api.searchImages).not.toHaveBeenCalled();
  });

  it("checks the selected plan account and model, then requires a new test on profile switch", async () => {
    const { root, controller, api } = setup();
    const settings = {
      ...openAiSettings,
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      verifiedProviders: ["brave"] as SearchProvider[],
      defaultProvider: "brave" as const,
      openaiAuthMode: "chatgpt" as const,
      openaiModels: ["selected-model"],
      openaiModel: "selected-model",
      chatgptActiveProfile: "alpha",
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptProfiles: ["alpha", "beta"].map((id) => ({
        id,
        account: null,
        connected: true,
        sharing: true,
      })),
    };
    api.searchSettings
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce({ ...settings, chatgptActiveProfile: "beta" });
    await controller.initialize();
    await controller.navigate("settings");
    expect(root.querySelector("#openaiKey")).toBeNull();
    button(root, plug("openai")).click();
    await vi.waitFor(() =>
      expect(controller.availableBulkProviders()).toEqual(["brave", "openai"]),
    );
    expect(api.testSearchConnection).toHaveBeenCalledExactlyOnceWith("openai", {
      model: "selected-model",
      authMode: "chatgpt",
      profileId: "alpha",
    });
    await controller.selectChatGptProfile("beta");
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    expect(button(root, plug("openai")).disabled).toBe(false);
    await controller.testSearchConnection("openai");
    expect(api.testSearchConnection).toHaveBeenLastCalledWith("openai", {
      model: "selected-model",
      authMode: "chatgpt",
      profileId: "beta",
    });
    await controller.disconnectChatGpt();
    expect(controller.availableBulkProviders()).not.toContain("openai");
    expect(api.setApiKey).not.toHaveBeenCalled();
  });
});
