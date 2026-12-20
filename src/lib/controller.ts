import {
  runBulkImageRegistration,
  stopBulkImageRegistration,
  type BulkImageRun,
} from "./bulk-image-registration.js";
import { SettingWrites, type Setting } from "./setting-writes.js";
import { backendEn } from "./locales/backend-en.js";
import { localizeBackendError } from "./backend-i18n.js";
import { t } from "./i18n.js";
import { SearchConnectionError } from "./types.js";
import type {
  AppApi,
  ImageCandidate,
  ItemPair,
  ListState,
  ListSummary,
  OpenAiAuthMode,
  PairProposal,
  Preference,
  ReportFormat,
  ReportView,
  SearchProvider,
  SearchSettings,
} from "./types.js";
import { createReport, matchingItems, reportHtml, reportMarkdown, reportPdf } from "./report.js";

export type { BulkImageRun } from "./bulk-image-registration.js";

export type View = "items" | "compare" | "ranking" | "tier" | "settings";
type ReadKind = "image" | "settings";
export type Modal =
  | { kind: "create-list" }
  | { kind: "rename-list"; listId: number }
  | { kind: "delete-list"; listId: number }
  | { kind: "reset-comparisons"; listId: number }
  | { kind: "export-list"; listId: number }
  | { kind: "export-report"; view: ReportView }
  | { kind: "import-list" }
  | { kind: "rename-item"; itemId: number }
  | { kind: "delete-item"; itemId: number }
  | { kind: "tags"; itemId?: number }
  | { kind: "image"; itemId: number }
  | { kind: "bulk-image" }
  | null;
export type AppState = {
  lists: ListSummary[];
  active: ListState | null;
  pair: PairProposal | null;
  comparisonPaused: boolean;
  canUndoAnswer: boolean;
  view: View;
  selectedTagIds: number[];
  itemNameQuery: string;
  itemsMissingImagesOnly: boolean;
  busy: boolean;
  initialized: boolean;
  fatal: boolean;
  error: string;
  notice: string;
  modal: Modal;
  exportIncludeImages: boolean;
  reportFormat: ReportFormat;
  tagDraft: string;
  tagEditingId: number | null;
  tagDeletingId: number | null;
  settings: SearchSettings | null;
  checkedProviders: SearchProvider[];
  testingProviders: SearchProvider[];
  pendingSettings: Set<Setting>;
  connectionErrors: Partial<Record<SearchProvider, string>>;
  settingErrors: Partial<Record<Setting, string>>;
  bulkProvider: SearchProvider | null;
  bulkRun: BulkImageRun | null;
  candidates: ImageCandidate[];
  searched: boolean;
  readPending: ReadKind | null;
  provider: SearchProvider | null;
  settingsReturnView: Exclude<View, "settings">;
  openaiAuthMode: OpenAiAuthMode;
  openaiModels: string[];
  imageSearchReturn: { itemId: number; listId: number; view: View } | null;
  drafts: {
    name: string;
    items: string;
    query: string;
    braveKey: string;
    openaiKey: string;
    openaiModel: string;
  };
};

export const answers: { value: Preference; label: string; key: string }[] = [
  { value: "a_strong", label: "Aが大好き", key: "1" },
  { value: "a_weak", label: "Aが好き", key: "2" },
  { value: "equal", label: "同じ", key: "3" },
  { value: "b_weak", label: "Bが好き", key: "4" },
  { value: "b_strong", label: "Bが大好き", key: "5" },
];

export const tagNameMaxLength = 30;
const searchProviders = ["brave", "openai"] as const;
const configuredField = {
  brave: "braveConfigured",
  openai: "openaiConfigured",
} as const;

function initialSearchSettings(): SearchSettings {
  return {
    verifiedProviders: [],
    braveConfigured: false,
    openaiConfigured: false,
    openaiModel: "",
    openaiModels: [],
    openaiCatalogId: null,
    openaiAuthMode: "api",
    chatgptConnected: false,
    chatgptSharing: false,
    chatgptAccount: null,
    chatgptProfiles: [],
    chatgptActiveProfile: null,
    defaultProvider: "brave",
  };
}

function hasCredentials(state: AppState, provider: SearchProvider): boolean {
  const settings = state.settings;
  return Boolean(
    settings &&
    state.checkedProviders.includes(provider) &&
    settings[configuredField[provider]] &&
    settings.errors?.[provider] === undefined &&
    (provider !== "openai" ||
      (settings.openaiAuthMode === state.openaiAuthMode &&
        settings.openaiModel === state.drafts.openaiModel &&
        settings.openaiModels.includes(settings.openaiModel) &&
        (settings.openaiAuthMode === "api" ||
          (settings.chatgptConnected && settings.chatgptSharing)))),
  );
}

function hasSaveError(state: AppState, provider: SearchProvider): boolean {
  if (provider !== "openai") return Boolean(state.settingErrors[provider]);
  return Boolean(
    state.settingErrors.model || (state.openaiAuthMode === "api" && state.settingErrors.openai),
  );
}

function openAiReady(state: AppState): boolean {
  const settings = state.settings;
  return Boolean(
    !state.busy &&
    !state.pendingSettings.has("model") &&
    settings?.openaiAuthMode === state.openaiAuthMode &&
    settings.openaiConfigured &&
    settings.errors?.openai === undefined &&
    state.checkedProviders.includes("openai") &&
    (state.openaiAuthMode === "api"
      ? !state.pendingSettings.has("openai") && !state.settingErrors.openai
      : settings.chatgptConnected && settings.chatgptSharing),
  );
}

export function canFetchOpenAiModels(state: AppState): boolean {
  return openAiReady(state) && !state.testingProviders.includes("openai");
}

export function canTestSearchConnection(state: AppState, provider: SearchProvider): boolean {
  if (state.busy || state.testingProviders.includes(provider) || hasSaveError(state, provider))
    return false;
  if (provider === "openai") {
    return canFetchOpenAiModels(state) && state.openaiModels.includes(state.drafts.openaiModel);
  }
  if (state.pendingSettings.has(provider)) return Boolean(state.drafts[`${provider}Key`].trim());
  return Boolean(
    state.settings?.[configuredField[provider]] && state.settings.errors?.[provider] === undefined,
  );
}

export function configuredSearchProviders(state: AppState): SearchProvider[] {
  return searchProviders.filter(
    (provider) =>
      state.settings?.verifiedProviders.includes(provider) &&
      hasCredentials(state, provider) &&
      !state.testingProviders.includes(provider) &&
      !state.connectionErrors[provider] &&
      !state.pendingSettings.has(provider) &&
      !hasSaveError(state, provider) &&
      (provider !== "openai" || !state.pendingSettings.has("model")),
  );
}

// IPC and network diagnostics may contain submitted values. Only display fixed messages.
function settingError(error: unknown, fallback: string): string {
  const message = errorMessage(error);
  return Object.hasOwn(backendEn, message)
    ? localizeBackendError(message)
    : localizeBackendError(t(fallback));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const comparisonRetryMessage = "リストが更新されています。もう一度比較を開始してください。";
const staleComparisonMessage = "リストが更新されています。最新の比較を読み直してください。";

export class AppController {
  readonly state: AppState = {
    lists: [],
    active: null,
    pair: null,
    comparisonPaused: false,
    canUndoAnswer: false,
    view: "items",
    selectedTagIds: [],
    itemNameQuery: "",
    itemsMissingImagesOnly: false,
    busy: false,
    initialized: false,
    fatal: false,
    error: "",
    notice: "",
    modal: null,
    exportIncludeImages: false,
    reportFormat: "pdf",
    tagDraft: "",
    tagEditingId: null,
    tagDeletingId: null,
    settings: null,
    checkedProviders: [],
    testingProviders: [],
    pendingSettings: new Set(),
    connectionErrors: {},
    settingErrors: {},
    bulkProvider: null,
    bulkRun: null,
    candidates: [],
    searched: false,
    readPending: null,
    provider: "brave",
    settingsReturnView: "items",
    openaiAuthMode: "api",
    openaiModels: [],
    imageSearchReturn: null,
    drafts: {
      name: "",
      items: "",
      query: "",
      braveKey: "",
      openaiKey: "",
      openaiModel: "",
    },
  };

  private readonly connectionRevisions = new Map<SearchProvider, symbol>();
  private readonly tests = new Map<SearchProvider, symbol>();
  private readonly writes = new SettingWrites(
    (field) => (field === "model" ? this.writeOpenAiSettings() : this.writeKey(field)),
    (field, error) => {
      this.state.pendingSettings.delete(field);
      if (error !== undefined) {
        // Restore the placeholder so even a one-model catalog allows a retry.
        if (field === "model") this.state.drafts.openaiModel = "";
        this.state.settingErrors[field] = settingError(
          error,
          "設定を保存できませんでした。入力内容と資格情報ストアを確認してください。",
        );
      }
      if (!this.state.pendingSettings.size)
        this.writeStatus?.(Object.keys(this.state.settingErrors).length ? "failed" : "saved");
      this.changed();
    },
  );
  private selectedSearchProvider = false;
  private hasLoadedOpenAiCatalog = false;
  private readRequest: symbol | null = null;
  private settingsRead: Promise<unknown> | null = null;
  private skippedPairs: { ids: ItemPair; remainingAnswers: number }[] = [];
  private lastAnswer: {
    pair: PairProposal;
    revision: number;
    skippedPairs: { ids: ItemPair; remainingAnswers: number }[];
  } | null = null;

  constructor(
    private readonly api: AppApi,
    private readonly changed: () => void,
    private readonly writeStatus?: (status: "pending" | "saved" | "failed") => void,
  ) {}

  private async perform(action: () => Promise<void>): Promise<void> {
    if (this.state.busy) return;
    this.state.busy = true;
    this.state.error = "";
    this.state.notice = "";
    this.changed();
    try {
      await action();
    } catch (error) {
      this.state.error = localizeBackendError(t(errorMessage(error)));
    } finally {
      this.state.busy = false;
      this.changed();
    }
  }

  async initialize(): Promise<void> {
    await this.perform(async () => {
      try {
        this.state.active = await this.loadFirstAvailableList();
        this.state.view = this.state.active?.convergence.converged ? "ranking" : "items";
        this.state.initialized = true;
      } catch (error) {
        this.state.fatal = true;
        throw error;
      }
    });
  }

  private async loadFirstAvailableList(): Promise<ListState | null> {
    this.state.selectedTagIds = [];
    this.state.itemNameQuery = "";
    this.state.itemsMissingImagesOnly = false;
    this.state.lists = await this.api.listSummaries();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const first = this.state.lists[0];
      if (!first) return null;
      try {
        const list = await this.api.getList(first.id);
        this.updateListSummary(list);
        return list;
      } catch (error) {
        // Another window may delete the list after the summaries were read.
        if (errorMessage(error) !== "リストが見つかりません。") throw error;
        this.state.lists = await this.api.listSummaries();
      }
    }
    if (this.state.lists.length > 0) {
      this.state.notice = t("リストが変更されました。リストを選択するか、新しく作成してください。");
    }
    return null;
  }

  async selectList(id: number): Promise<void> {
    this.cancelRead("settings");
    await this.perform(async () => {
      this.state.imageSearchReturn = null;
      const list = await this.api
        .getList(id)
        .catch((error: unknown) => this.handleListError(id, error));
      if (list.id !== this.state.active?.id) this.state.drafts.items = "";
      this.acceptCommittedList(list);
      this.state.modal = null;
      this.state.view = list.convergence.converged ? "ranking" : "items";
    });
  }

  setItemFilters(query: string, missingOnly: boolean): void {
    if (this.state.busy) return;
    this.state.itemNameQuery = query;
    this.state.itemsMissingImagesOnly = missingOnly;
    this.changed();
  }

  toggleTag(tagId: number): void {
    if (this.state.busy || !this.state.active?.tags.some((tag) => tag.id === tagId)) return;
    const selected = this.state.selectedTagIds;
    this.state.selectedTagIds = selected.includes(tagId)
      ? selected.filter((id) => id !== tagId)
      : [...selected, tagId];
    this.changed();
  }

  async navigate(view: View): Promise<void> {
    if (
      view === "settings" &&
      (this.state.readPending === "settings" ||
        (this.state.view === "settings" && !this.state.modal))
    )
      return;
    this.cancelRead("settings");
    if (this.state.busy) return;
    this.state.imageSearchReturn =
      view === "settings" && this.state.modal?.kind === "image" && this.state.active
        ? { itemId: this.state.modal.itemId, listId: this.state.active.id, view: this.state.view }
        : null;
    if (view === "settings" && this.state.view !== "settings")
      this.state.settingsReturnView = this.state.view;
    if (view === "compare") {
      // Resuming a converged list resets its ranking window and invalidates undo.
      if (this.lastAnswer && this.state.active?.convergence.converged) {
        this.state.view = "compare";
        this.state.modal = null;
        this.state.error = "";
        this.changed();
        return;
      }
      await this.startComparison();
      return;
    }
    this.state.view = view;
    this.state.modal = null;
    this.state.error = "";
    // Reopening during a connection test must not restore its previous success.
    if (view === "settings" && !this.tests.size) await this.loadSettings("settings");
    else this.changed();
  }

  closeSettings(): void {
    if (this.state.view !== "settings" || this.state.modal) return;
    this.cancelRead("settings");
    if (this.state.busy) return;
    // Returning to an existing comparison must not request a new pair or reset undo.
    this.state.view = this.state.settingsReturnView;
    this.state.imageSearchReturn = null;
    this.state.error = "";
    this.state.notice = "";
    this.changed();
  }

  availableBulkProviders(): SearchProvider[] {
    return configuredSearchProviders(this.state);
  }

  async checkSearchSettings(): Promise<void> {
    if (this.tests.size) return;
    const modal = this.state.modal;
    if (modal?.kind === "image" || modal?.kind === "bulk-image") await this.loadSettings("image");
    else if (this.state.view === "settings" && !modal) await this.loadSettings("settings");
  }

  openBulkImages(): void {
    if (this.state.busy || this.state.view !== "items" || !this.state.active) return;
    const missing = this.state.active.items.filter((item) => !item.image);
    const providers = this.availableBulkProviders();
    if (!missing.length) return;
    this.state.bulkProvider = this.onlyBulkProvider(providers);
    this.state.bulkRun = null;
    this.state.error = "";
    this.state.modal = { kind: "bulk-image" };
    this.changed();
  }

  stopBulkImages(): void {
    stopBulkImageRegistration(this.state, this.changed);
  }

  async runBulkImages(): Promise<void> {
    const list = this.state.active;
    const provider = this.state.bulkProvider;
    if (
      this.state.busy ||
      !list ||
      this.state.modal?.kind !== "bulk-image" ||
      !provider ||
      !this.availableBulkProviders().includes(provider)
    )
      return;
    const itemIds = list.items.filter((item) => !item.image).map((item) => item.id);
    if (!itemIds.length) return;
    await runBulkImageRegistration(this.state, itemIds, {
      registerImage: (itemId) =>
        this.runSearch(provider, () => this.api.autoRegisterImage(list.id, itemId, provider)),
      refreshList: async () => {
        const latest = await this.api
          .getList(list.id)
          .catch((error: unknown) => this.handleListError(list.id, error));
        await this.acceptList(latest);
      },
      changed: this.changed,
    });
  }

  private async readSettings<T>(load: () => Promise<T>): Promise<T | null> {
    const request = this.readRequest;
    const writes = this.writes.flush();
    if (writes) await writes;
    // UI cancellation leaves the native worker holding the single settings-read slot.
    if (this.settingsRead) await this.settingsRead.catch(() => undefined);
    if (this.readRequest !== request) return null;
    const reading = load();
    this.settingsRead = reading;
    try {
      return await reading;
    } finally {
      if (this.settingsRead === reading) this.settingsRead = null;
    }
  }

  private async loadSettings(kind: ReadKind): Promise<void> {
    await this.performRead(
      kind,
      async () => {
        const request = this.readRequest;
        try {
          return await this.readSettings(() => this.api.searchSettings());
        } catch (error) {
          if (this.readRequest === request) {
            const message = errorMessage(error);
            this.acceptSettings({
              ...initialSearchSettings(),
              ...this.state.settings,
              errors: { brave: message, openai: message },
            });
          }
          throw error;
        }
      },
      (settings) => {
        if (settings) this.acceptSettings(settings);
      },
    );
  }

  private acceptOpenAiSettings(current: SearchSettings): void {
    // A mode change or catalog fetch checks only OpenAI. Keep Brave's independent state.
    const previous = this.state.settings ?? initialSearchSettings();
    const settings = {
      ...current,
      braveConfigured: previous.braveConfigured,
      defaultProvider: previous.defaultProvider,
      verifiedProviders: [
        ...previous.verifiedProviders.filter((provider) => provider === "brave"),
        ...current.verifiedProviders.filter((provider) => provider === "openai"),
      ],
    };
    if (previous.errors?.brave !== undefined)
      settings.errors = { ...settings.errors, brave: previous.errors.brave };
    this.acceptSettings(settings, ["openai"]);
  }

  private acceptSettings(
    current: SearchSettings,
    checked: SearchProvider[] = [...searchProviders],
  ): void {
    const settings = { ...current };
    const previous = this.state.settings;
    if (
      previous &&
      this.state.checkedProviders.includes("openai") &&
      current.errors?.openai === undefined &&
      (current.openaiAuthMode !== previous.openaiAuthMode ||
        current.openaiModel !== previous.openaiModel ||
        (current.openaiAuthMode === "chatgpt" &&
          (current.chatgptActiveProfile !== previous.chatgptActiveProfile ||
            current.chatgptAccount !== previous.chatgptAccount)))
    ) {
      this.invalidateConnection("openai");
      settings.verifiedProviders = settings.verifiedProviders.filter(
        (provider) => provider !== "openai",
      );
    }
    for (const provider of searchProviders) {
      if (current.errors?.[provider] !== undefined) {
        const field = configuredField[provider];
        settings[field] = this.state.settings?.[field] ?? false;
        if (
          provider === "openai" &&
          this.state.settings &&
          current.openaiAuthMode === this.state.settings.openaiAuthMode
        ) {
          settings.openaiModel = this.state.settings.openaiModel;
          settings.openaiModels = this.state.settings.openaiModels;
          settings.openaiCatalogId = this.state.settings.openaiCatalogId;
          settings.chatgptConnected = this.state.settings.chatgptConnected;
          settings.chatgptSharing = this.state.settings.chatgptSharing;
          settings.chatgptAccount = this.state.settings.chatgptAccount;
          settings.chatgptProfiles = this.state.settings.chatgptProfiles;
          settings.chatgptActiveProfile = this.state.settings.chatgptActiveProfile;
        }
      }
    }
    if (checked.includes("openai")) {
      if (current.errors?.openai === undefined || !previous)
        this.state.openaiAuthMode = settings.openaiAuthMode;
      if (current.errors?.openai === undefined && this.state.settingErrors.model) {
        delete this.state.settingErrors.model;
        if (!this.state.pendingSettings.size && !Object.keys(this.state.settingErrors).length)
          this.writeStatus?.("saved");
      }
      this.state.openaiModels =
        settings.openaiAuthMode === this.state.openaiAuthMode &&
        settings.openaiConfigured &&
        settings.openaiCatalogId &&
        settings.errors?.openai === undefined &&
        (settings.openaiAuthMode === "api" ||
          (settings.chatgptConnected && settings.chatgptSharing))
          ? settings.openaiModels
          : [];
      if (this.state.openaiModels.length) this.hasLoadedOpenAiCatalog = true;
      this.state.drafts.openaiModel = this.state.openaiModels.includes(settings.openaiModel)
        ? settings.openaiModel
        : "";
    }
    this.state.settings = settings;
    this.state.checkedProviders = searchProviders.filter(
      (provider) =>
        this.state.checkedProviders.includes(provider) ||
        (checked.includes(provider) && current.errors?.[provider] === undefined),
    );
    this.updateProviders();
  }

  private onlyBulkProvider(providers: SearchProvider[]): SearchProvider | null {
    const preferred = this.state.settings?.defaultProvider;
    return providers.length === 1 && preferred && searchProviders.includes(preferred)
      ? providers[0]!
      : null;
  }

  private updateProviders(): void {
    const providers = configuredSearchProviders(this.state);
    // Choose an initial provider only once. A removed or failed selection
    // requires an explicit new choice, even when only one alternative remains.
    if (!this.selectedSearchProvider && this.state.settings) {
      const preferred = this.state.settings.defaultProvider;
      if (!preferred || !searchProviders.includes(preferred)) {
        // A retired provider in an older setting requires an explicit new choice.
        this.state.provider = null;
        this.selectedSearchProvider = true;
      } else if (providers.length) {
        this.state.provider = providers.includes(preferred) ? preferred : providers[0]!;
        this.selectedSearchProvider = true;
      }
    }
    if (this.state.modal?.kind === "bulk-image" && !this.state.bulkRun) {
      if (this.state.bulkProvider) {
        if (!providers.includes(this.state.bulkProvider)) this.state.bulkProvider = null;
      } else this.state.bulkProvider = this.onlyBulkProvider(providers);
    }
  }

  async openModal(modal: Exclude<Modal, null>): Promise<void> {
    this.cancelRead("settings");
    if (this.state.busy) return;
    const target =
      "listId" in modal ? this.state.lists.find((list) => list.id === modal.listId) : null;
    if ("listId" in modal && !target) return;
    if (modal.kind === "export-report" && (!this.state.active || this.state.view !== modal.view))
      return;
    this.state.imageSearchReturn = null;
    this.state.modal = modal;
    this.state.error = "";
    this.state.exportIncludeImages = false;
    this.state.reportFormat = "pdf";
    this.state.tagDraft = "";
    this.state.tagEditingId = null;
    this.state.tagDeletingId = null;
    const item =
      "itemId" in modal
        ? this.state.active?.items.find((entry) => entry.id === modal.itemId)
        : undefined;
    this.state.drafts.name =
      modal.kind === "rename-list" ? (target?.name ?? "") : (item?.name ?? "");
    this.state.drafts.query = item?.name ?? "";
    this.state.candidates = [];
    this.state.searched = false;
    this.changed();
  }

  closeModal(): void {
    if (this.state.busy && this.state.readPending !== "image") return;
    const wasBulkImages = this.state.modal?.kind === "bulk-image";
    this.cancelRead("image");
    this.state.modal = null;
    this.state.bulkRun = null;
    if (!wasBulkImages) this.state.error = "";
    this.changed();
  }

  private acceptCommittedList(list: ListState): void {
    // Keep committed state usable even if a later sidebar refresh fails.
    const previous = this.state.active;
    if (this.lastAnswer?.pair.listId !== list.id || this.lastAnswer.revision !== list.revision)
      this.clearUndoAnswer();
    // Replacing the ranking window also detects resets with unchanged answer counts.
    if (
      previous?.id !== list.id ||
      list.comparisonCount < previous.comparisonCount ||
      list.comparisonWindow[0] > previous.comparisonWindow[1]
    )
      this.skippedPairs = [];
    else {
      // Saved progress also includes answers committed by another window.
      const savedAnswers = list.comparisonCount - previous.comparisonCount;
      this.skippedPairs = this.skippedPairs
        .map((entry) => ({ ...entry, remainingAnswers: entry.remainingAnswers - savedAnswers }))
        .filter(
          ({ ids, remainingAnswers }) =>
            remainingAnswers > 0 && ids.every((id) => list.items.some((item) => item.id === id)),
        );
    }
    this.state.selectedTagIds =
      previous?.id !== list.id
        ? []
        : this.state.selectedTagIds.filter((id) => list.tags.some((tag) => tag.id === id));
    if (previous?.id !== list.id) {
      this.state.itemNameQuery = "";
      this.state.itemsMissingImagesOnly = false;
    }
    this.state.active = list;
    this.state.pair = null;
    this.state.comparisonPaused = false;
    const modal = this.state.modal;
    if (
      modal?.kind === "tags" &&
      modal.itemId !== undefined &&
      !list.items.some((item) => item.id === modal.itemId)
    ) {
      this.state.modal = null;
      this.state.tagDraft = "";
      this.state.tagEditingId = null;
      this.state.tagDeletingId = null;
    }
    this.updateListSummary(list);
  }

  private clearUndoAnswer(): void {
    this.lastAnswer = null;
    this.state.canUndoAnswer = false;
  }

  editTag(tagId: number | null): void {
    if (this.state.modal?.kind !== "tags" || this.state.busy) return;
    const tag = this.state.active?.tags.find((entry) => entry.id === tagId);
    this.state.tagEditingId = tag?.id ?? null;
    this.state.tagDeletingId = null;
    this.state.tagDraft = tag?.name ?? "";
    this.state.error = "";
    this.changed();
  }

  deleteTagPrompt(tagId: number | null): void {
    if (this.state.modal?.kind !== "tags" || this.state.busy) return;
    this.state.tagDeletingId = this.state.active?.tags.some((tag) => tag.id === tagId)
      ? tagId
      : null;
    this.state.tagEditingId = null;
    this.state.error = "";
    this.changed();
  }

  async saveTag(): Promise<void> {
    const list = this.state.active;
    const modal = this.state.modal;
    if (!list || modal?.kind !== "tags") return;
    const name = this.state.tagDraft.trim();
    const editingId = this.state.tagEditingId;
    if (editingId !== null && name === list.tags.find((tag) => tag.id === editingId)?.name) {
      this.editTag(null);
      return;
    }
    await this.perform(async () => {
      if (!name) throw new Error(t("タグ名を入力してください。"));
      if (Array.from(name).length > tagNameMaxLength)
        throw new Error(t("タグ名は{max}文字以内にしてください。", { max: tagNameMaxLength }));
      let result: ListState;
      if (editingId === null) {
        result = await this.api.createTag(list.id, name, modal.itemId).catch((error: unknown) => {
          if (errorMessage(error) === "同じ名前のタグが既にあります。")
            return this.handleTagError(list.id, error);
          if (modal.itemId === undefined) return this.handleListError(list.id, error);
          return this.handleItemError(list.id, modal.itemId, error);
        });
      } else {
        result = await this.api
          .renameTag(list.id, editingId, name)
          .catch((error: unknown) => this.handleTagError(list.id, error));
      }
      this.acceptCommittedList(result);
      this.state.tagDraft = "";
      this.state.tagEditingId = null;
    });
  }

  async confirmTagDelete(): Promise<void> {
    const list = this.state.active;
    const tagId = this.state.tagDeletingId;
    if (!list || this.state.modal?.kind !== "tags" || tagId === null) return;
    await this.perform(async () => {
      const result = await this.api
        .deleteTag(list.id, tagId)
        .catch((error: unknown) => this.handleTagError(list.id, error));
      this.acceptCommittedList(result);
      this.state.tagDeletingId = null;
    });
  }

  async toggleItemTag(tagId: number, checked: boolean): Promise<void> {
    const list = this.state.active;
    const modal = this.state.modal;
    if (
      !list ||
      modal?.kind !== "tags" ||
      modal.itemId === undefined ||
      !list.tags.some((tag) => tag.id === tagId)
    )
      return;
    const item = list.items.find((entry) => entry.id === modal.itemId);
    if (!item) return;
    await this.perform(async () => {
      const result = await this.api
        .setItemTag(list.id, item.id, tagId, checked)
        .catch((error: unknown) => {
          if (errorMessage(error) === "タグが見つかりません。")
            return this.handleTagError(list.id, error);
          return this.handleItemError(list.id, item.id, error);
        });
      this.acceptCommittedList(result);
    });
  }

  private updateListSummary(list: ListState): void {
    const summary: ListSummary = {
      id: list.id,
      name: list.name,
      itemCount: list.items.length,
      comparisonCount: list.comparisonCount,
      converged: list.convergence.converged,
    };
    this.state.lists = [...this.state.lists.filter((entry) => entry.id !== list.id), summary].sort(
      (a, b) => a.id - b.id,
    );
  }

  private async acceptList(list: ListState): Promise<void> {
    this.acceptCommittedList(list);
    await this.refreshListSummaries(list.id);
  }

  private async refreshListSummaries(listId: number): Promise<void> {
    this.state.lists = await this.api.listSummaries();
    if (!this.state.lists.some((entry) => entry.id === listId)) {
      await this.handleListError(listId, new Error("リストが見つかりません。"));
    }
  }

  async duplicateList(listId: number): Promise<void> {
    if (!this.state.lists.some((list) => list.id === listId)) return;
    this.cancelRead("settings");
    await this.perform(async () => {
      const copy = await this.api
        .duplicateList(listId)
        .catch((error: unknown) => this.handleListError(listId, error));
      this.state.modal = null;
      this.state.drafts.name = "";
      this.state.drafts.items = "";
      this.state.drafts.query = "";
      this.state.tagDraft = "";
      this.state.tagEditingId = null;
      this.state.tagDeletingId = null;
      this.state.candidates = [];
      this.state.searched = false;
      this.state.view = "items";
      await this.acceptList(copy);
    });
  }

  setExportIncludeImages(includeImages: boolean): void {
    if (
      this.state.busy ||
      (this.state.modal?.kind !== "export-list" && this.state.modal?.kind !== "export-report")
    )
      return;
    this.state.exportIncludeImages = includeImages;
    this.changed();
  }

  setReportFormat(format: ReportFormat): void {
    if (this.state.busy || this.state.modal?.kind !== "export-report") return;
    this.state.reportFormat = format;
    if (format === "markdown") this.state.exportIncludeImages = false;
    this.changed();
  }

  async exportReport(): Promise<void> {
    const list = this.state.active;
    const modal = this.state.modal;
    if (!list || modal?.kind !== "export-report" || this.state.view !== modal.view) return;
    const tags = [...this.state.selectedTagIds];
    const format = this.state.reportFormat;
    const imageIds =
      format !== "markdown" && this.state.exportIncludeImages
        ? matchingItems(list.items, tags)
            .filter((item) => item.image)
            .map((item) => item.id)
        : [];
    await this.perform(async () => {
      const images = await this.api
        .reportImages(list.id, list.revision, imageIds)
        .catch((error: unknown) => this.handleListError(list.id, error));
      const report = createReport(list, modal.view, tags, images);
      const bytes =
        format === "pdf"
          ? await reportPdf(report)
          : new TextEncoder().encode(
              format === "markdown" ? reportMarkdown(report) : reportHtml(report),
            );
      if (bytes.length > 50 * 1024 * 1024)
        throw new Error(
          t(
            format === "markdown"
              ? "出力する表は 50 MiB 以内にしてください。タグで絞り込んで再試行できます。"
              : "出力する表は 50 MiB 以内にしてください。画像を含めずに再試行できます。",
          ),
        );
      if (!(await this.api.saveReport(format, bytes, modal.view))) return;
      this.state.modal = null;
      this.state.notice = t("{view}を {format} で出力しました。", {
        view: t(modal.view === "ranking" ? "ランキング" : "Tier 表"),
        format: format === "markdown" ? "Markdown" : format.toUpperCase(),
      });
    });
  }

  async exportList(): Promise<void> {
    if (this.state.modal?.kind !== "export-list") return;
    const { listId } = this.state.modal;
    const includeImages = this.state.exportIncludeImages;
    await this.perform(async () => {
      const saved = await this.api
        .exportList(listId, includeImages)
        .catch((error: unknown) => this.handleListError(listId, error));
      if (!saved) return;
      this.state.modal = null;
      this.state.notice = t("リストをエクスポートしました。");
    });
  }

  async importList(): Promise<void> {
    if (this.state.modal?.kind !== "import-list") return;
    await this.perform(async () => {
      const imported = await this.api.importList();
      if (!imported) return;
      this.state.modal = null;
      this.state.drafts.name = "";
      this.state.drafts.items = "";
      this.state.drafts.query = "";
      this.state.view = "items";
      this.state.notice = t("新しいリストとしてインポートしました。");
      this.acceptCommittedList(imported);
      try {
        await this.refreshListSummaries(imported.id);
      } catch (error) {
        throw new Error(
          t("インポート後のリスト一覧を更新できませんでした: {error}", {
            error: localizeBackendError(t(errorMessage(error))),
          }),
          {
            cause: error,
          },
        );
      }
    });
  }

  async saveName(): Promise<void> {
    const modal = this.state.modal;
    const list = this.state.active;
    const name = this.state.drafts.name.trim();
    if (
      !modal ||
      (modal.kind !== "create-list" && modal.kind !== "rename-list" && modal.kind !== "rename-item")
    )
      return;
    if (
      (modal.kind === "rename-list" &&
        name === this.state.lists.find((entry) => entry.id === modal.listId)?.name) ||
      (modal.kind === "rename-item" &&
        name === list?.items.find((item) => item.id === modal.itemId)?.name)
    ) {
      this.closeModal();
      return;
    }
    await this.perform(async () => {
      if (!name) throw new Error(t("名前を入力してください。"));
      let result: ListState;
      if (modal.kind === "create-list") {
        result = await this.api.createList(name);
        this.state.drafts.items = "";
      } else if (modal.kind === "rename-list")
        result = await this.api
          .renameList(modal.listId, name)
          .catch((error: unknown) => this.handleListError(modal.listId, error));
      else if (modal.kind === "rename-item" && list)
        result = await this.api
          .renameItem(list.id, modal.itemId, name)
          .catch((error: unknown) => this.handleItemError(list.id, modal.itemId, error));
      else return;
      this.state.modal = null;
      if (modal.kind === "rename-list" && modal.listId !== list?.id) {
        this.updateListSummary(result);
        return;
      }
      this.state.view = "items";
      await this.acceptList(result);
    });
  }

  async confirmDelete(): Promise<void> {
    const list = this.state.active;
    const modal = this.state.modal;
    if (modal?.kind !== "delete-list" && modal?.kind !== "delete-item") return;
    await this.perform(async () => {
      if (modal.kind === "delete-list") {
        await this.api
          .deleteList(modal.listId)
          .catch((error: unknown) => this.handleListError(modal.listId, error));
        this.state.modal = null;
        this.state.lists = this.state.lists.filter((entry) => entry.id !== modal.listId);
        if (modal.listId !== list?.id) return;
        this.state.active = null;
        this.clearUndoAnswer();
        this.state.pair = null;
        this.state.drafts.items = "";
        this.state.active = await this.loadFirstAvailableList();
      } else if (list) {
        const result = await this.api
          .deleteItem(list.id, modal.itemId)
          .catch((error: unknown) => this.handleItemError(list.id, modal.itemId, error));
        this.state.modal = null;
        await this.acceptList(result);
      }
      this.state.view = "items";
    });
  }

  async addItems(): Promise<void> {
    const list = this.state.active;
    const names = this.state.drafts.items
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter(Boolean);
    if (!list) return;
    await this.perform(async () => {
      if (names.length === 0) throw new Error(t("項目名を入力してください。"));
      const result = await this.api
        .addItems(list.id, names)
        .catch((error: unknown) => this.handleListError(list.id, error));
      this.state.drafts.items = "";
      await this.acceptList(result);
      this.state.notice = t("{count}件の項目を追加しました。", { count: names.length });
    });
  }

  async resetComparisons(): Promise<void> {
    if (this.state.modal?.kind !== "reset-comparisons") return;
    const { listId } = this.state.modal;
    await this.perform(async () => {
      const reset = await this.api
        .resetComparisons(listId)
        .catch((error: unknown) => this.handleListError(listId, error));
      this.state.modal = null;
      if (listId !== this.state.active?.id) {
        this.updateListSummary(reset);
        this.state.notice = t("「{name}」の比較をリセットしました。", { name: reset.name });
        return;
      }
      this.skippedPairs = [];
      this.acceptCommittedList(reset);
      this.state.view = "ranking";
      this.state.notice = t("比較をリセットしました。「比較する」からやり直せます。");
    });
  }

  async startComparison(retrySkipped = false): Promise<void> {
    const list = this.state.active;
    if (!list || this.state.busy) return;
    await this.perform(async () => {
      this.state.pair = null;
      this.state.comparisonPaused = false;
      this.state.view = "compare";
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await this.api
          .resumeList(list.id)
          .catch((error: unknown) => this.handleListError(list.id, error));
        this.acceptCommittedList(current);
        const skipped = retrySkipped ? [] : this.skippedPairs;
        let pair: PairProposal | null;
        try {
          pair = await this.api.nextPair(
            list.id,
            skipped.map(({ ids }) => ids),
            current.revision,
          );
        } catch (error) {
          if (errorMessage(error) === staleComparisonMessage) continue;
          return this.handleListError(list.id, error);
        }
        if (pair && pair.revision !== current.revision) continue;
        if (!pair && current.items.length >= 2 && !skipped.length) continue;
        await this.refreshListSummaries(list.id);
        this.skippedPairs = skipped;
        this.state.pair = pair;
        this.state.comparisonPaused = !pair && current.items.length >= 2 && skipped.length > 0;
        this.state.view = pair || this.state.comparisonPaused ? "compare" : "items";
        return;
      }
      throw new Error(t(comparisonRetryMessage));
    });
  }

  async resumeSkippedComparisons(): Promise<void> {
    if (this.state.comparisonPaused && !this.state.modal) await this.startComparison(true);
  }

  async skipComparison(): Promise<void> {
    const pair = this.state.pair;
    const list = this.state.active;
    if (!pair || !list || this.state.view !== "compare" || this.state.modal) return;
    await this.perform(async () => {
      const ids: ItemPair = [Math.min(pair.a.id, pair.b.id), Math.max(pair.a.id, pair.b.id)];
      const skipped = [
        ...this.skippedPairs,
        { ids, remainingAnswers: Math.max(1, list.items.length - 1) },
      ];
      const next = await this.api
        .nextPair(
          pair.listId,
          skipped.map((entry) => entry.ids),
          pair.revision,
        )
        .catch((error: unknown) => {
          if (errorMessage(error) === staleComparisonMessage) {
            this.state.pair = null;
            throw new Error(t(comparisonRetryMessage), { cause: error });
          }
          return this.handleListError(pair.listId, error);
        });
      if (next && next.revision !== pair.revision) {
        this.state.pair = null;
        throw new Error(t(comparisonRetryMessage));
      }
      this.skippedPairs = skipped;
      this.state.pair = next;
      this.state.comparisonPaused = !next;
    });
  }

  private async handleListError(listId: number, error: unknown): Promise<never> {
    if (errorMessage(error) === "リストが見つかりません。") {
      this.state.lists = this.state.lists.filter((entry) => entry.id !== listId);
      const modal = this.state.modal;
      if (modal && "listId" in modal && modal.listId === listId) this.state.modal = null;
      if (this.state.active && this.state.active.id !== listId) {
        this.state.lists = await this.api.listSummaries();
        if (this.state.lists.some((entry) => entry.id === this.state.active?.id)) throw error;
      }
      this.state.pair = null;
      this.state.comparisonPaused = false;
      this.skippedPairs = [];
      this.state.active = null;
      this.clearUndoAnswer();
      this.state.modal = null;
      this.state.candidates = [];
      this.state.searched = false;
      this.state.drafts.items = "";
      this.state.notice = "";
      this.state.view = "items";
      this.state.active = await this.loadFirstAvailableList();
      this.state.view = this.state.active?.convergence.converged ? "ranking" : "items";
    }
    throw error;
  }

  private async handleTagError(listId: number, error: unknown): Promise<never> {
    const message = errorMessage(error);
    if (message !== "タグが見つかりません。" && message !== "同じ名前のタグが既にあります。")
      return this.handleListError(listId, error);
    if (message === "タグが見つかりません。") {
      this.state.tagDraft = "";
      this.state.tagEditingId = null;
      this.state.tagDeletingId = null;
    }
    const current = await this.api
      .getList(listId)
      .catch((reloadError: unknown) => this.handleListError(listId, reloadError));
    this.acceptCommittedList(current);
    throw error;
  }

  private async handleItemError(listId: number, itemId: number, error: unknown): Promise<never> {
    if (errorMessage(error) !== "項目が見つかりません。")
      return this.handleListError(listId, error);
    this.state.modal = null;
    this.state.candidates = [];
    this.state.searched = false;
    this.state.pair = null;
    this.state.view = "items";
    const list = this.state.active;
    if (list?.id === listId) {
      this.acceptCommittedList({
        ...list,
        items: list.items.filter((item) => item.id !== itemId),
        convergence: { ...list.convergence, converged: false },
      });
      const current = await this.api
        .getList(listId)
        .catch((reloadError: unknown) => this.handleListError(listId, reloadError));
      await this.acceptList(current);
    }
    throw error;
  }

  async answer(preference: Preference): Promise<void> {
    const pair = this.state.pair;
    if (!pair || this.state.view !== "compare" || this.state.modal) return;
    await this.perform(async () => {
      const skippedPairs = this.skippedPairs;
      let result: ListState;
      try {
        result = await this.api.answer(pair, preference);
      } catch (error) {
        if (errorMessage(error) === staleComparisonMessage) {
          this.clearUndoAnswer();
          this.state.pair = null;
          throw new Error(t(comparisonRetryMessage), { cause: error });
        }
        return this.handleListError(pair.listId, error);
      }
      // Drop the used proposal before any later I/O; it must never be submitted twice.
      this.acceptCommittedList(result);
      this.lastAnswer = { pair, revision: result.revision, skippedPairs };
      this.state.canUndoAnswer = true;
      if (result.convergence.converged) {
        this.state.view = "ranking";
        this.state.notice = t("順位ほぼ確定。比較を続けることもできます。");
      }
      await this.refreshListSummaries(result.id);
      if (!result.convergence.converged) {
        const next = await this.api
          .nextPair(
            result.id,
            this.skippedPairs.map(({ ids }) => ids),
            result.revision,
          )
          .catch((error: unknown) => this.handleListError(result.id, error));
        if (next && next.revision !== result.revision) throw new Error(t(comparisonRetryMessage));
        if (!next && !this.skippedPairs.length) throw new Error(t(comparisonRetryMessage));
        this.state.pair = next;
        this.state.comparisonPaused = !next;
      }
    });
  }

  async undoAnswer(): Promise<void> {
    const answer = this.lastAnswer;
    if (!answer || this.state.modal || this.state.busy) return;
    this.cancelRead("settings");
    await this.perform(async () => {
      let restored: ListState;
      try {
        restored = await this.api.undoAnswer(answer.pair.listId, answer.revision);
      } catch (error) {
        if (
          errorMessage(error) === staleComparisonMessage ||
          errorMessage(error) === "取り消せる回答がありません。"
        ) {
          this.clearUndoAnswer();
          this.state.pair = null;
          const current = await this.api
            .getList(answer.pair.listId)
            .catch((reloadError: unknown) => this.handleListError(answer.pair.listId, reloadError));
          this.acceptCommittedList(current);
        }
        return this.handleListError(answer.pair.listId, error);
      }
      this.clearUndoAnswer();
      this.acceptCommittedList(restored);
      this.skippedPairs = answer.skippedPairs;
      const a = restored.items.find((item) => item.id === answer.pair.a.id);
      const b = restored.items.find((item) => item.id === answer.pair.b.id);
      if (!a || !b) throw new Error(t(comparisonRetryMessage));
      this.state.pair = { listId: restored.id, revision: restored.revision, a, b };
      this.state.view = "compare";
      this.state.notice = t("直前の回答を取り消しました。同じペアにもう一度回答できます。");
      await this.refreshListSummaries(restored.id);
    });
  }

  private async runSearch<T>(provider: SearchProvider, action: () => Promise<T>): Promise<T> {
    const revision = this.connectionRevisions.get(provider);
    try {
      return await action();
    } catch (error) {
      if (
        error instanceof SearchConnectionError &&
        revision === this.connectionRevisions.get(provider)
      ) {
        this.invalidateConnection(provider);
        this.changed();
      }
      throw error;
    }
  }

  async searchImages(): Promise<void> {
    const query = this.state.drafts.query.trim();
    if (this.state.busy || this.state.modal?.kind !== "image") return;
    if (!query) {
      this.state.error = t("検索語は1〜400文字、50語以内で入力してください。");
      this.changed();
      return;
    }
    const provider = this.state.provider;
    if (!provider || !this.availableBulkProviders().includes(provider)) {
      this.state.error = t("疎通テストに成功した検索元を選択してください。");
      this.changed();
      return;
    }
    await this.performRead(
      "image",
      () => this.runSearch(provider, () => this.api.searchImages(provider, query)),
      (candidates) => {
        this.state.candidates = candidates;
        this.state.searched = true;
      },
    );
  }

  private cancelRead(kind: ReadKind): void {
    if (this.state.readPending !== kind) return;
    this.readRequest = null;
    this.state.readPending = null;
    this.state.busy = false;
  }

  private async performRead<T>(
    kind: ReadKind,
    load: () => Promise<T>,
    accept: (result: T) => void,
  ): Promise<void> {
    if (this.state.busy) return;
    const request = Symbol();
    this.readRequest = request;
    this.state.busy = true;
    this.state.readPending = kind;
    this.state.error = "";
    this.state.notice = "";
    this.changed();
    try {
      const result = await load();
      if (this.readRequest === request) accept(result);
    } catch (error) {
      if (this.readRequest === request) {
        this.state.error = localizeBackendError(t(errorMessage(error)));
      }
    } finally {
      // A dismissed read must not update a new screen or release a later operation.
      if (this.readRequest === request) {
        this.cancelRead(kind);
        this.changed();
      }
    }
  }

  async changeImage(source: "local" | "none" | ImageCandidate): Promise<void> {
    const list = this.state.active;
    const modal = this.state.modal;
    if (!list || modal?.kind !== "image") return;
    await this.perform(async () => {
      let result: ListState | null;
      try {
        if (source === "local") result = await this.api.setLocalImage(list.id, modal.itemId);
        else if (source === "none") result = await this.api.removeImage(list.id, modal.itemId);
        else result = await this.api.setRemoteImage(list.id, modal.itemId, source);
      } catch (error) {
        return this.handleItemError(list.id, modal.itemId, error);
      }
      if (!result) return;
      this.state.modal = null;
      await this.acceptList(result);
    });
  }

  private invalidateConnection(provider: SearchProvider): void {
    this.connectionRevisions.set(provider, Symbol());
    this.tests.delete(provider);
    this.state.testingProviders = [...this.tests.keys()];
    delete this.state.connectionErrors[provider];
    const settings = this.state.settings;
    if (settings?.verifiedProviders.includes(provider)) {
      this.state.settings = {
        ...settings,
        verifiedProviders: settings.verifiedProviders.filter((entry) => entry !== provider),
      };
    }
  }

  private queueSetting(field: Setting, immediate: boolean): Promise<void> {
    this.invalidateConnection(field === "model" ? "openai" : field);
    if (!this.state.pendingSettings.size) this.writeStatus?.("pending");
    this.state.pendingSettings.add(field);
    delete this.state.settingErrors[field];
    this.state.notice = "";
    this.state.error = "";
    const scheduled = this.writes.schedule(field, immediate);
    this.changed();
    return scheduled;
  }

  editSearchSetting(field: Setting, value: string): void {
    if (this.state.view !== "settings" || this.state.modal || this.state.busy) return;
    if (field === "model") {
      if (!openAiReady(this.state) || !this.state.openaiModels.includes(value)) return;
      this.state.drafts.openaiModel = value;
    } else this.state.drafts[`${field}Key` as const] = value;
    void this.queueSetting(field, field === "model");
  }

  flushSettings(): Promise<void> | null {
    return this.writes.flush();
  }

  private async writeKey(provider: SearchProvider): Promise<() => void> {
    const field = `${provider}Key` as const;
    const draft = this.state.drafts[field];
    const key = draft.trim();
    if (draft && !key) throw new Error("APIキーの形式が正しくありません。");
    await this.api.setApiKey(provider, key);
    // Restore A → B → A after loading a catalog. Never probe Brave or
    // initiate credential reads just because a first key was typed.
    let restored: SearchSettings | null = null;
    if (
      provider === "openai" &&
      key &&
      this.hasLoadedOpenAiCatalog &&
      this.state.openaiAuthMode === "api"
    ) {
      if (this.settingsRead) await this.settingsRead.catch(() => undefined);
      // A failed restore cannot undo the key save. Fall back to an empty selector.
      const current = await this.api.searchSettings(true).catch(() => null);
      if (
        current?.openaiAuthMode === "api" &&
        current.openaiConfigured &&
        current.errors?.openai === undefined
      )
        restored = current;
    }
    return () => {
      this.state.drafts[field] = "";
      // A late API key acknowledgement must not undo a queued switch to ChatGPT.
      if (
        provider === "openai" &&
        (this.state.openaiAuthMode === "chatgpt" ||
          this.state.settings?.openaiAuthMode === "chatgpt")
      )
        return;
      const settings: SearchSettings = {
        ...initialSearchSettings(),
        ...this.state.settings,
        [configuredField[provider]]: Boolean(key),
      };
      if (provider === "openai") {
        settings.openaiModel = restored?.openaiModel ?? "";
        settings.openaiModels = restored?.openaiModels ?? [];
        settings.openaiCatalogId = restored?.openaiCatalogId ?? null;
      }
      if (settings.errors) {
        settings.errors = { ...settings.errors };
        delete settings.errors[provider];
      }
      this.acceptSettings(settings, [provider]);
      if (!key && this.state.view === "settings") this.state.notice = t("APIキーを削除しました。");
    };
  }

  async changeOpenAiAuthMode(mode: OpenAiAuthMode): Promise<void> {
    if (this.state.view !== "settings" || this.state.modal || this.state.busy) return;
    this.state.openaiAuthMode = mode;
    this.state.openaiModels = [];
    this.state.drafts.openaiModel = "";
    await this.queueSetting("model", true);
  }

  private async writeOpenAiSettings(): Promise<() => void> {
    const draft = this.state.drafts.openaiModel;
    const [model, authMode] = await this.api.saveOpenAiSettings(
      draft || null,
      this.state.openaiAuthMode,
      draft ? this.state.settings!.openaiCatalogId : null,
    );
    if (!draft) {
      if (this.settingsRead) await this.settingsRead.catch(() => undefined);
      const settings = await this.api.searchSettings(true);
      return () => this.acceptOpenAiSettings(settings);
    }
    return () => {
      this.state.settings = {
        ...this.state.settings!,
        openaiModel: model,
        openaiAuthMode: authMode,
      };
      this.state.drafts.openaiModel = model;
    };
  }

  async testSearchConnection(provider: SearchProvider): Promise<void> {
    if (
      this.state.view !== "settings" ||
      this.state.modal ||
      !canTestSearchConnection(this.state, provider)
    )
      return;
    this.invalidateConnection(provider);
    const request = Symbol();
    this.tests.set(provider, request);
    this.state.testingProviders = [...this.tests.keys()];
    this.changed();
    try {
      const writes = this.writes.flush();
      if (writes) await writes;
      if (
        this.tests.get(provider) !== request ||
        !hasCredentials(this.state, provider) ||
        hasSaveError(this.state, provider)
      )
        return;
      const settings = this.state.settings!;
      await this.api.testSearchConnection(
        provider,
        provider === "openai"
          ? {
              model: settings.openaiModel,
              authMode: settings.openaiAuthMode,
              profileId:
                settings.openaiAuthMode === "chatgpt" ? settings.chatgptActiveProfile : null,
            }
          : null,
      );
      if (this.tests.get(provider) !== request) return;
      const current = this.state.settings!;
      this.state.settings = {
        ...current,
        verifiedProviders: [...new Set([...current.verifiedProviders, provider])],
      };
    } catch (error) {
      if (this.tests.get(provider) === request)
        this.state.connectionErrors[provider] = settingError(
          error,
          "疎通テストに失敗しました。通信状態や接続設定を確認してください。",
        );
    } finally {
      if (this.tests.get(provider) === request) {
        this.tests.delete(provider);
        this.state.testingProviders = [...this.tests.keys()];
        this.updateProviders();
        this.changed();
      }
    }
  }

  resumeImageSearch(): void {
    const target = this.state.imageSearchReturn;
    if (
      this.state.busy ||
      !target ||
      this.state.active?.id !== target.listId ||
      !this.state.active.items.some((item) => item.id === target.itemId)
    )
      return;
    this.state.view = target.view;
    this.state.modal = { kind: "image", itemId: target.itemId };
    this.state.imageSearchReturn = null;
    this.state.error = "";
    this.changed();
  }

  async refreshOpenAiModels(): Promise<void> {
    if (this.state.view !== "settings" || this.state.modal || !canFetchOpenAiModels(this.state))
      return;
    const settings = this.state.settings!;
    const mode = settings.openaiAuthMode;
    const profile = mode === "chatgpt" ? settings.chatgptActiveProfile : null;
    await this.performRead(
      "settings",
      async () => {
        try {
          return await this.readSettings(async () => {
            const request = this.readRequest;
            await this.runSearch("openai", () =>
              this.api.openAiModels(mode, profile, settings.openaiCatalogId),
            );
            if (this.readRequest !== request) return null;
            // The native side associates the list and selection with this exact credential.
            return this.api.searchSettings(true);
          });
        } catch (error) {
          throw new Error(
            t("モデル一覧を取得できませんでした: {error}", {
              error: localizeBackendError(t(errorMessage(error))),
            }),
            { cause: error },
          );
        }
      },
      (current) => {
        if (current) this.acceptOpenAiSettings(current);
      },
    );
  }

  async connectChatGpt(newAccount = false): Promise<void> {
    if (this.state.view !== "settings" || this.state.modal) return;
    await this.perform(async () => {
      const writes = this.writes.flush();
      if (writes) await writes;
      this.invalidateConnection("openai");
      this.state.openaiModels = [];
      this.state.drafts.openaiModel = "";
      let failure: string | null = null;
      try {
        await this.api.connectChatGpt(newAccount);
      } catch (error) {
        failure = localizeBackendError(t(errorMessage(error)));
      }
      await this.confirmChatGptStatus(failure);
      this.state.notice = t("ChatGPTの接続状態を更新しました。");
    });
  }

  async selectChatGptProfile(profileId: string): Promise<void> {
    if (
      this.state.view !== "settings" ||
      this.state.modal ||
      !this.state.settings?.chatgptProfiles.some((profile) => profile.id === profileId) ||
      this.state.settings.chatgptActiveProfile === profileId
    )
      return;
    await this.perform(async () => {
      const writes = this.writes.flush();
      if (writes) await writes;
      this.invalidateConnection("openai");
      this.state.openaiModels = [];
      this.state.drafts.openaiModel = "";
      let failure: string | null = null;
      try {
        await this.api.selectChatGptProfile(profileId);
      } catch (error) {
        failure = localizeBackendError(t(errorMessage(error)));
      }
      await this.confirmChatGptStatus(failure);
      this.state.notice = t("保存済みのChatGPTアカウントを選択しました。");
    });
  }

  private async confirmChatGptStatus(failure: string | null): Promise<void> {
    if (this.settingsRead) await this.settingsRead.catch(() => undefined);
    try {
      const settings = await this.api.searchSettings();
      this.acceptSettings(settings);
      if (settings.errors?.openai !== undefined) {
        failure = [
          failure,
          t("接続状態を再確認できませんでした: {error}", {
            error: localizeBackendError(
              t(settings.errors.openai || "資格情報を読み取れませんでした。"),
            ),
          }),
        ]
          .filter(Boolean)
          .join(" ");
      }
    } catch (error) {
      const message = errorMessage(error);
      if (this.state.settings) {
        this.state.settings = {
          ...this.state.settings,
          errors: { ...this.state.settings.errors, openai: message },
        };
      }
      this.state.checkedProviders = this.state.checkedProviders.filter(
        (provider) => provider !== "openai",
      );
      failure = [
        failure,
        t("接続状態を再確認できませんでした: {error}", { error: localizeBackendError(t(message)) }),
      ]
        .filter(Boolean)
        .join(" ");
    }
    if (failure !== null) throw new Error(failure);
  }

  async disconnectChatGpt(): Promise<void> {
    if (this.state.view !== "settings" || this.state.modal) return;
    await this.perform(async () => {
      const writes = this.writes.flush();
      if (writes) await writes;
      this.invalidateConnection("openai");
      this.state.openaiModels = [];
      this.state.drafts.openaiModel = "";
      let failure: string | null = null;
      try {
        await this.api.disconnectChatGpt();
      } catch (error) {
        failure = localizeBackendError(t(errorMessage(error)));
      }
      if (this.state.settings) {
        const activeProfile = this.state.settings.chatgptActiveProfile;
        this.state.settings = {
          ...this.state.settings,
          chatgptConnected: false,
          chatgptSharing: false,
          chatgptAccount: null,
          chatgptProfiles: this.state.settings.chatgptProfiles.map((profile) =>
            profile.id === activeProfile
              ? { ...profile, connected: false, sharing: false }
              : profile,
          ),
          openaiConfigured:
            this.state.settings.openaiAuthMode === "api" && this.state.settings.openaiConfigured,
        };
      }
      if (this.settingsRead) await this.settingsRead.catch(() => undefined);
      try {
        this.acceptSettings(await this.api.searchSettings());
      } catch (error) {
        if (this.state.settings) {
          this.state.checkedProviders = this.state.checkedProviders.filter(
            (provider) => provider !== "openai",
          );
        }
        failure = [
          failure,
          t("接続状態を再確認できませんでした: {error}", {
            error: localizeBackendError(t(errorMessage(error))),
          }),
        ]
          .filter(Boolean)
          .join(" ");
      }
      if (failure !== null) throw new Error(failure);
      this.state.notice = t("ChatGPTとの接続を解除しました。");
    });
  }

  async openChatGptUsage(): Promise<void> {
    if (this.state.view !== "settings" || this.state.modal) return;
    await this.perform(() => this.api.openChatGptUsage());
  }
}
