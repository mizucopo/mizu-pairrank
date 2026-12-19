export type Preference = "a_strong" | "a_weak" | "equal" | "b_weak" | "b_strong";
export type SearchProvider = "brave" | "openai";
export type OpenAiAuthMode = "api" | "chatgpt";
export type AutoRegisterOutcome = "registered" | "skipped" | "unavailable";
export type ReportView = "ranking" | "tier";
export type ReportFormat = "html" | "pdf" | "markdown";
export type Rating = { mu: number; sigma: number };
export type ImageAsset = { path: string; sourceUrl: string | null };
export type Tag = { id: number; listId: number; name: string };
export type Item = {
  id: number;
  listId: number;
  name: string;
  image: ImageAsset | null;
  rating: Rating;
  comparisonCount: number;
  tagIds: number[];
};
export type Convergence = {
  converged: boolean;
  maxSigma: number;
  maxRankSpan: number | null;
  observedAnswers: number;
  requiredAnswers: number;
};
export type ListSummary = {
  id: number;
  name: string;
  itemCount: number;
  comparisonCount: number;
  converged: boolean;
};
export type ListState = {
  id: number;
  name: string;
  revision: number;
  comparisonWindow: [firstSnapshotId: number, lastSnapshotId: number];
  items: Item[];
  tags: Tag[];
  comparisonCount: number;
  convergence: Convergence;
};
export type PairProposal = { listId: number; revision: number; a: Item; b: Item };
export type ItemPair = [number, number];
export type ImageCandidate = {
  id: string;
  title: string;
  previewUrl: string;
  sourceUrl: string;
};
export type ChatGptProfile = {
  id: string;
  account: string | null;
  connected: boolean;
  sharing: boolean;
};
export class SearchConnectionError extends Error {}

export type SearchSettings = {
  verifiedProviders: SearchProvider[];
  braveConfigured: boolean;
  openaiConfigured: boolean;
  openaiModel: string;
  openaiModels: string[];
  openaiCatalogId: string | null;
  openaiAuthMode: OpenAiAuthMode;
  chatgptConnected: boolean;
  chatgptSharing: boolean;
  chatgptAccount: string | null;
  chatgptProfiles: ChatGptProfile[];
  chatgptActiveProfile: string | null;
  defaultProvider: SearchProvider | null;
  errors?: Partial<Record<SearchProvider, string>>;
};
export type AppApi = {
  listSummaries: () => Promise<ListSummary[]>;
  getList: (listId: number) => Promise<ListState>;
  createList: (name: string) => Promise<ListState>;
  duplicateList: (listId: number) => Promise<ListState>;
  exportList: (listId: number, includeImages: boolean) => Promise<boolean>;
  reportImages: (
    listId: number,
    expectedRevision: number,
    itemIds: number[],
  ) => Promise<Record<string, string>>;
  saveReport: (format: ReportFormat, bytes: Uint8Array, view: ReportView) => Promise<boolean>;
  importList: () => Promise<ListState | null>;
  renameList: (listId: number, name: string) => Promise<ListState>;
  deleteList: (listId: number) => Promise<void>;
  addItems: (listId: number, names: string[]) => Promise<ListState>;
  renameItem: (listId: number, itemId: number, name: string) => Promise<ListState>;
  deleteItem: (listId: number, itemId: number) => Promise<ListState>;
  createTag: (listId: number, name: string, itemId?: number) => Promise<ListState>;
  renameTag: (listId: number, tagId: number, name: string) => Promise<ListState>;
  deleteTag: (listId: number, tagId: number) => Promise<ListState>;
  setItemTag: (
    listId: number,
    itemId: number,
    tagId: number,
    assigned: boolean,
  ) => Promise<ListState>;
  resumeList: (listId: number) => Promise<ListState>;
  resetComparisons: (listId: number) => Promise<ListState>;
  nextPair: (
    listId: number,
    excludedPairs?: ItemPair[],
    expectedRevision?: number,
  ) => Promise<PairProposal | null>;
  answer: (pair: PairProposal, preference: Preference) => Promise<ListState>;
  undoAnswer: (listId: number, expectedRevision: number) => Promise<ListState>;
  searchSettings: (openaiOnly?: boolean) => Promise<SearchSettings>;
  testSearchConnection: (
    provider: SearchProvider,
    expectedOpenai: { model: string; authMode: OpenAiAuthMode; profileId: string | null } | null,
  ) => Promise<void>;
  setApiKey: (provider: SearchProvider, key: string) => Promise<void>;
  saveOpenAiSettings: (
    model: string | null,
    authMode: OpenAiAuthMode,
    catalogId: string | null,
  ) => Promise<[string, OpenAiAuthMode]>;
  openAiModels: (
    authMode: OpenAiAuthMode,
    profileId: string | null,
    catalogId: string | null,
  ) => Promise<string[]>;
  connectChatGpt: (newAccount: boolean) => Promise<void>;
  selectChatGptProfile: (profileId: string) => Promise<void>;
  disconnectChatGpt: () => Promise<void>;
  openChatGptUsage: () => Promise<void>;
  searchImages: (provider: SearchProvider, query: string) => Promise<ImageCandidate[]>;
  autoRegisterImage: (
    listId: number,
    itemId: number,
    provider: SearchProvider,
  ) => Promise<AutoRegisterOutcome>;
  setLocalImage: (listId: number, itemId: number) => Promise<ListState | null>;
  setRemoteImage: (listId: number, itemId: number, candidate: ImageCandidate) => Promise<ListState>;
  removeImage: (listId: number, itemId: number) => Promise<ListState>;
};
