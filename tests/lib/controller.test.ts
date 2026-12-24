import { describe, expect, it, vi } from "vitest";

import { SearchConnectionError } from "../../src/lib/types.js";
import { AppController } from "../../src/lib/controller.js";
import * as report from "../../src/lib/report.js";
import type {
  AppApi,
  SearchProvider,
  ImageCandidate,
  ListState,
  ListSummary,
  PairProposal,
  ReportFormat,
  ReportView,
} from "../../src/lib/types.js";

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

function list(id = 1): ListState {
  return {
    id,
    name: `リスト${id}`,
    revision: 4,
    comparisonWindow: [1, 1],
    items: [1, 2].map((offset) => ({
      id: id * 10 + offset,
      listId: id,
      name: `項目${offset}`,
      image: null,
      rating: { mu: 25, sigma: 25 / 3 },
      comparisonCount: 0,
      tagIds: [],
    })),
    tags: [],
    comparisonCount: 0,
    convergence: {
      converged: false,
      maxSigma: 25 / 3,
      maxRankSpan: 0,
      observedAnswers: 0,
      requiredAnswers: 20,
    },
  };
}

function summary(value: ListState): ListSummary {
  return {
    id: value.id,
    name: value.name,
    itemCount: value.items.length,
    comparisonCount: value.comparisonCount,
    converged: value.convergence.converged,
  };
}

function proposal(value: ListState): PairProposal {
  const [b, a] = value.items;
  if (!a || !b) throw new Error("The fixture needs two items");
  return { listId: value.id, revision: value.revision, a, b };
}

function backend(first = list(), second = list(2)) {
  const settings = {
    ...openAiSettings,
    braveConfigured: false,
    defaultProvider: "brave" as const,
  };
  return {
    listSummaries: vi
      .fn<AppApi["listSummaries"]>()
      .mockResolvedValue([summary(first), summary(second)]),
    getList: vi
      .fn<AppApi["getList"]>()
      .mockImplementation(async (id) => (id === first.id ? first : second)),
    createList: vi.fn<AppApi["createList"]>().mockResolvedValue(first),
    duplicateList: vi.fn<AppApi["duplicateList"]>().mockResolvedValue(first),
    exportList: vi.fn<AppApi["exportList"]>().mockResolvedValue(true),
    reportImages: vi.fn<AppApi["reportImages"]>().mockResolvedValue({}),
    saveReport: vi.fn<AppApi["saveReport"]>().mockResolvedValue(true),
    importList: vi.fn<AppApi["importList"]>().mockResolvedValue(first),
    renameList: vi.fn<AppApi["renameList"]>().mockResolvedValue(first),
    deleteList: vi.fn<AppApi["deleteList"]>().mockResolvedValue(undefined),
    addItems: vi.fn<AppApi["addItems"]>().mockResolvedValue(first),
    renameItem: vi.fn<AppApi["renameItem"]>().mockResolvedValue(first),
    deleteItem: vi.fn<AppApi["deleteItem"]>().mockResolvedValue(first),
    createTag: vi.fn<AppApi["createTag"]>().mockResolvedValue(first),
    renameTag: vi.fn<AppApi["renameTag"]>().mockResolvedValue(first),
    deleteTag: vi.fn<AppApi["deleteTag"]>().mockResolvedValue(first),
    setItemTag: vi.fn<AppApi["setItemTag"]>().mockResolvedValue(first),
    resumeList: vi.fn<AppApi["resumeList"]>().mockResolvedValue(first),
    resetComparisons: vi.fn<AppApi["resetComparisons"]>().mockResolvedValue(first),
    nextPair: vi.fn<AppApi["nextPair"]>().mockResolvedValue(proposal(first)),
    answer: vi.fn<AppApi["answer"]>().mockResolvedValue(first),
    undoAnswer: vi.fn<AppApi["undoAnswer"]>().mockResolvedValue(first),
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
    setLocalImage: vi.fn<AppApi["setLocalImage"]>().mockResolvedValue(first),
    setRemoteImage: vi.fn<AppApi["setRemoteImage"]>().mockResolvedValue(first),
    removeImage: vi.fn<AppApi["removeImage"]>().mockResolvedValue(first),
  } satisfies AppApi;
}

const reportPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

function savedReportHtml(api: ReturnType<typeof backend>, index = 0): string {
  const call = api.saveReport.mock.calls[index];
  if (!call) throw new Error("No report was saved");
  expect(call[0]).toBe("html");
  expect(call[1]).toBeInstanceOf(Uint8Array);
  return new TextDecoder().decode(call[1]);
}

async function comparison() {
  const initial = list();
  const api = backend(initial);
  const controller = new AppController(api, vi.fn());
  await controller.initialize();
  await controller.startComparison();
  const saved: ListState = {
    ...initial,
    revision: initial.revision + 1,
    comparisonCount: 1,
    items: initial.items.map((item, index) => ({
      ...item,
      rating: { mu: index ? 27 : 23, sigma: 6.5 },
      comparisonCount: 1,
    })),
    convergence: { ...initial.convergence, observedAnswers: 1, maxSigma: 6.5 },
  };
  return { initial, saved, api, controller };
}

async function skippingComparison(itemCount = 3) {
  const fixture = list();
  const initial: ListState = {
    ...fixture,
    items: Array.from({ length: itemCount }, (_, index) => ({
      ...fixture.items[0]!,
      id: 11 + index,
      name: `項目${index + 1}`,
    })),
  };
  let current = initial;
  let beforeAnswer = initial;
  const api = backend(initial);
  api.resumeList.mockImplementation(async () => current);
  api.getList.mockImplementation(async () => current);
  api.nextPair.mockImplementation(async (_id, excluded = []) => {
    for (const a of current.items) {
      for (const b of current.items) {
        if (a.id >= b.id || excluded.some(([x, y]) => x === a.id && y === b.id)) continue;
        return { listId: current.id, revision: current.revision, a: b, b: a };
      }
    }
    return null;
  });
  api.answer.mockImplementation(async () => {
    beforeAnswer = current;
    current = {
      ...current,
      revision: current.revision + 1,
      comparisonCount: current.comparisonCount + 1,
      comparisonWindow: [current.comparisonWindow[0], current.comparisonWindow[1] + 1],
    };
    return current;
  });
  api.undoAnswer.mockImplementation(async () => {
    current = { ...beforeAnswer, revision: current.revision + 1 };
    return current;
  });
  const controller = new AppController(api, vi.fn());
  await controller.initialize();
  await controller.startComparison();
  return {
    initial,
    api,
    controller,
    updateFromOtherWindow: (updated: ListState) => {
      current = updated;
    },
  };
}

describe("skipping comparisons", () => {
  it("excludes the displayed pair without changing ratings, counts, history or revision", async () => {
    const { controller, api, initial } = await skippingComparison();
    const before = structuredClone(controller.state.active);
    const skipped = controller.state.pair;
    await controller.skipComparison();
    expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [[11, 12]], initial.revision);
    expect(controller.state.pair).not.toEqual(skipped);
    expect(controller.state.active).toEqual(before);
    expect(api.answer).not.toHaveBeenCalled();
    expect(api.resumeList).toHaveBeenCalledTimes(1);
    expect(controller.state.comparisonPaused).toBe(false);
  });

  it.each([3, 5])(
    "returns a skipped pair after %i items minus one saved answers",
    async (count) => {
      const { controller, api } = await skippingComparison(count);
      const skipped = controller.state.pair;
      await controller.skipComparison();
      for (let answer = 1; answer < count - 1; answer += 1) {
        await controller.answer("equal");
        expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
        expect(controller.state.pair?.a.id).not.toBe(skipped?.a.id);
      }
      await controller.answer("equal");
      expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
      expect(controller.state.pair?.a.id).toBe(skipped?.a.id);
      expect(controller.state.pair?.b.id).toBe(skipped?.b.id);
      expect(api.answer).toHaveBeenCalledTimes(count - 1);
    },
  );

  it.each([2, 3])(
    "pauses after all pairs are skipped with %i items and explicitly resumes",
    async (count) => {
      const { controller, api, initial } = await skippingComparison(count);
      const pairs = (count * (count - 1)) / 2;
      for (let index = 0; index < pairs; index += 1) await controller.skipComparison();
      expect(controller.state.pair).toBeNull();
      expect(controller.state.view).toBe("compare");
      expect(controller.state.comparisonPaused).toBe(true);
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.active?.convergence.converged).toBe(false);
      expect(api.nextPair).toHaveBeenCalledTimes(pairs + 1);
      await controller.skipComparison();
      await controller.answer("equal");
      expect(api.nextPair).toHaveBeenCalledTimes(pairs + 1);
      expect(api.answer).not.toHaveBeenCalled();
      // Merely reopening the Compare tab must not lose the cooldown.
      await controller.navigate("ranking");
      await controller.navigate("compare");
      expect(controller.state.comparisonPaused).toBe(true);
      await controller.resumeSkippedComparisons();
      expect(controller.state.pair).not.toBeNull();
      expect(controller.state.comparisonPaused).toBe(false);
      expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [], initial.revision);
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.error).toBe("");
    },
  );

  it("keeps the proposal and cooldown unchanged on selection failure so skip can be retried", async () => {
    const { controller, api } = await skippingComparison();
    const pair = controller.state.pair;
    api.nextPair.mockRejectedValueOnce(new Error("選択に失敗"));
    await controller.skipComparison();
    expect(controller.state.pair).toEqual(pair);
    expect(controller.state.error).toBe("選択に失敗");
    await controller.skipComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    expect(controller.state.error).toBe("");
  });

  it("does not advance a cooldown when an answer fails", async () => {
    const { controller, api } = await skippingComparison();
    await controller.skipComparison();
    api.answer.mockRejectedValueOnce("保存に失敗");
    await controller.answer("a_weak");
    await controller.answer("a_weak");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("a_weak");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
  });

  it("counts refreshed answers from another window once toward the cooldown", async () => {
    const { controller, api, initial, updateFromOtherWindow } = await skippingComparison();
    await controller.skipComparison();
    const firstAnswer = {
      ...initial,
      revision: initial.revision + 1,
      comparisonCount: 1,
    };
    updateFromOtherWindow(firstAnswer);
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    updateFromOtherWindow({
      ...firstAnswer,
      revision: firstAnswer.revision + 1,
      comparisonCount: 2,
    });
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
    expect(controller.state.pair?.a.id).toBe(12);
    expect(api.answer).not.toHaveBeenCalled();
  });

  it("preserves cooldowns across metadata changes without saved answers", async () => {
    const { controller, api, initial, updateFromOtherWindow } = await skippingComparison();
    await controller.skipComparison();
    updateFromOtherWindow({ ...initial, name: "別窓で名前変更", revision: initial.revision + 1 });
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("equal");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("equal");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
  });

  it("clears all held pairs when refreshed comparison progress has been reset elsewhere", async () => {
    const { controller, api, initial, updateFromOtherWindow } = await skippingComparison();
    await controller.answer("equal");
    for (let index = 0; index < 3; index += 1) await controller.skipComparison();
    expect(controller.state.comparisonPaused).toBe(true);
    const reset = { ...initial, revision: initial.revision + 2 };
    updateFromOtherWindow(reset);
    await controller.startComparison();
    expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [], reset.revision);
    expect(controller.state.comparisonPaused).toBe(false);
    expect(controller.state.pair).not.toBeNull();
    expect(controller.state.active).toEqual(reset);
  });

  it.each([0, 3])(
    "detects a reset from another window even when its answer count returns to %i",
    async (count) => {
      const { controller, api, initial, updateFromOtherWindow } = await skippingComparison();
      for (let index = 0; index < count; index += 1) await controller.answer("equal");
      for (let index = 0; index < 3; index += 1) await controller.skipComparison();
      expect(controller.state.comparisonPaused).toBe(true);
      const reset: ListState = {
        ...initial,
        revision: initial.revision + count * 2 + 1,
        comparisonCount: count,
        comparisonWindow: [100, 100 + count],
      };
      updateFromOtherWindow(reset);
      await controller.startComparison();
      expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [], reset.revision);
      expect(controller.state.comparisonPaused).toBe(false);
      expect(controller.state.pair).not.toBeNull();
    },
  );

  it("retains a cooldown as the ordinary ranking window rolls forward", async () => {
    const { controller, api, initial, updateFromOtherWindow } = await skippingComparison(5);
    const before: ListState = {
      ...initial,
      revision: initial.revision + 20,
      comparisonCount: 20,
      comparisonWindow: [1, 21],
    };
    updateFromOtherWindow(before);
    await controller.startComparison();
    await controller.skipComparison();
    updateFromOtherWindow({
      ...before,
      revision: before.revision + 1,
      comparisonCount: 21,
      comparisonWindow: [2, 22],
    });
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("equal");
    await controller.answer("equal");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("equal");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
  });

  it("rejects a stale skip proposal without treating it as exhaustion", async () => {
    const { controller, api } = await skippingComparison();
    api.nextPair.mockRejectedValueOnce(
      "リストが更新されています。最新の比較を読み直してください。",
    );
    await controller.skipComparison();
    expect(controller.state.pair).toBeNull();
    expect(controller.state.comparisonPaused).toBe(false);
    expect(controller.state.error).toContain("もう一度比較を開始");
    await controller.startComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
    expect(controller.state.pair).not.toBeNull();
  });

  it("gates duplicate skips, answers and modal operations while selecting a pair", async () => {
    const { controller, api } = await skippingComparison();
    const next = controller.state.pair!;
    let finish!: () => void;
    api.nextPair.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(next);
        }),
    );
    const pending = controller.skipComparison();
    await controller.skipComparison();
    await controller.answer("equal");
    await controller.resumeSkippedComparisons();
    expect(api.nextPair).toHaveBeenCalledTimes(2);
    expect(api.answer).not.toHaveBeenCalled();
    finish();
    await pending;
    await controller.openModal({ kind: "rename-list", listId: 1 });
    await controller.skipComparison();
    expect(api.nextPair).toHaveBeenCalledTimes(2);
  });

  it("clears held pairs on comparison reset and list switch", async () => {
    const { controller, api, initial } = await skippingComparison();
    await controller.skipComparison();
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    await controller.resetComparisons();
    await controller.startComparison();
    expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [], initial.revision);
    await controller.skipComparison();
    api.getList.mockResolvedValueOnce(list(2));
    await controller.selectList(2);
    await controller.selectList(initial.id);
    await controller.startComparison();
    expect(api.nextPair).toHaveBeenLastCalledWith(initial.id, [], initial.revision);
  });
});

async function listSelection(context: "startup" | "after deletion") {
  const api = backend();
  const controller = new AppController(api, vi.fn());
  if (context === "after deletion") {
    await controller.initialize();
    controller.state.drafts.items = "deleted list draft";
    await controller.openModal({ kind: "delete-list", listId: 1 });
  }
  const load = () => (context === "startup" ? controller.initialize() : controller.confirmDelete());
  return { api, controller, load };
}

describe("comparison reset", () => {
  it("requires confirmation and preserves the current comparison on cancellation", async () => {
    const { controller, api } = await comparison();
    const before = controller.state.active;
    const pair = controller.state.pair;
    await controller.resetComparisons();
    expect(api.resetComparisons).not.toHaveBeenCalled();
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    controller.closeModal();
    expect(api.resetComparisons).not.toHaveBeenCalled();
    expect(controller.state.active).toBe(before);
    expect(controller.state.pair).toBe(pair);
    expect(controller.state.view).toBe("compare");
  });

  it("accepts the reset state, clears the old pair and summary, and compares again", async () => {
    const { controller, api, saved, initial } = await comparison();
    const tag = { id: 1, listId: initial.id, name: "お気に入り" };
    const reset = { ...initial, revision: saved.revision + 1, tags: [tag] };
    controller.state.active = { ...saved, tags: [tag] };
    controller.toggleTag(tag.id);
    api.resetComparisons.mockResolvedValue(reset);
    // A reset response is sufficient even if a subsequent sidebar read would fail.
    api.listSummaries.mockRejectedValueOnce("一覧を取得できません。");
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    await controller.resetComparisons();
    expect(api.resetComparisons).toHaveBeenCalledExactlyOnceWith(initial.id);
    expect(controller.state.active).toEqual(reset);
    expect(controller.state.pair).toBeNull();
    expect(controller.state.modal).toBeNull();
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.selectedTagIds).toEqual([tag.id]);
    expect(controller.state.lists.find((entry) => entry.id === initial.id)).toEqual(summary(reset));
    expect(controller.state.notice).toContain("比較をリセットしました");
    expect(controller.state.error).toBe("");
    api.listSummaries.mockReset().mockResolvedValue([summary(reset)]);
    api.resumeList.mockResolvedValue(reset);
    api.nextPair.mockResolvedValue(proposal(reset));
    await controller.startComparison();
    expect(controller.state.pair?.revision).toBe(reset.revision);
    expect(controller.state.view).toBe("compare");
  });

  it("retains the warning and saved state after an error so the user can retry", async () => {
    const { controller, api } = await comparison();
    const before = controller.state.active;
    const pair = controller.state.pair;
    api.resetComparisons.mockRejectedValueOnce("保存に失敗しました。");
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    await controller.resetComparisons();
    expect(controller.state.error).toBe("保存に失敗しました。");
    expect(controller.state.modal?.kind).toBe("reset-comparisons");
    expect(controller.state.active).toBe(before);
    expect(controller.state.pair).toBe(pair);
    expect(controller.state.notice).toBe("");
    await controller.resetComparisons();
    expect(api.resetComparisons).toHaveBeenCalledTimes(2);
    expect(controller.state.modal).toBeNull();
  });

  it("blocks repeat writes, dismissal and navigation while a reset is pending", async () => {
    const { controller, api } = await comparison();
    let finish: ((value: ListState) => void) | undefined;
    api.resetComparisons.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    const pending = controller.resetComparisons();
    await controller.resetComparisons();
    controller.closeModal();
    await controller.navigate("items");
    expect(controller.state.modal?.kind).toBe("reset-comparisons");
    expect(controller.state.view).toBe("compare");
    expect(api.resetComparisons).toHaveBeenCalledTimes(1);
    if (!finish || !controller.state.active) throw new Error("Missing pending reset");
    finish(controller.state.active);
    await pending;
    expect(controller.state.busy).toBe(false);
  });

  it("recovers when another instance deleted the selected list", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    api.resetComparisons.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    await controller.openModal({ kind: "reset-comparisons", listId: 1 });
    await controller.resetComparisons();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.error).toBe("リストが見つかりません。");
  });
});

describe("ranking and tier reports", () => {
  it.each<[ReportView, ReportFormat]>([
    ["ranking", "html"],
    ["ranking", "pdf"],
    ["tier", "html"],
    ["tier", "pdf"],
  ])("sends the active %s view when saving %s", async (view, format) => {
    const render = vi
      .spyOn(report, "reportPdf")
      .mockResolvedValue(new Uint8Array([37, 80, 68, 70, 45]));
    try {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.navigate(view);
      await controller.openModal({ kind: "export-report", view });
      controller.setReportFormat(format);
      await controller.exportReport();
      expect(api.saveReport).toHaveBeenCalledExactlyOnceWith(format, expect.any(Uint8Array), view);
    } finally {
      render.mockRestore();
    }
  });

  it("keeps rendered PDF bytes unchanged when handing them to the API", async () => {
    const bytes = new Uint8Array([37, 80, 68, 70, 45]);
    const render = vi.spyOn(report, "reportPdf").mockResolvedValueOnce(bytes);
    try {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.navigate("ranking");
      await controller.openModal({ kind: "export-report", view: "ranking" });

      await controller.exportReport();

      expect(api.saveReport).toHaveBeenCalledOnce();
      expect(api.saveReport.mock.calls[0]?.[1]).toBe(bytes);
    } finally {
      render.mockRestore();
    }
  });

  it.each([50 * 1024 * 1024, 50 * 1024 * 1024 + 1])(
    "checks the %i-byte report size before handing typed bytes to the API",
    async (size) => {
      const bytes = new Uint8Array(size);
      const render = vi.spyOn(report, "reportPdf").mockResolvedValueOnce(bytes);
      try {
        const api = backend();
        const controller = new AppController(api, vi.fn());
        await controller.initialize();
        await controller.navigate("ranking");
        await controller.openModal({ kind: "export-report", view: "ranking" });

        await controller.exportReport();

        if (size === 50 * 1024 * 1024) {
          expect(api.saveReport).toHaveBeenCalledOnce();
          expect(api.saveReport.mock.calls[0]?.[1] === bytes).toBe(true);
          expect(controller.state.modal).toBeNull();
        } else {
          expect(api.saveReport).not.toHaveBeenCalled();
          expect(controller.state.error).toContain("50 MiB");
          expect(controller.state.modal?.kind).toBe("export-report");
        }
      } finally {
        render.mockRestore();
      }
    },
  );

  it("requires an active report view and modal, and resets format and image opt-in on reopen", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.exportReport();
    controller.setReportFormat("html");
    expect(controller.state.reportFormat).toBe("pdf");
    await controller.openModal({ kind: "export-report", view: "ranking" });
    expect(controller.state.modal).toBeNull();
    expect(api.saveReport).not.toHaveBeenCalled();

    await controller.navigate("ranking");
    await controller.openModal({ kind: "export-report", view: "ranking" });
    expect(controller.state.reportFormat).toBe("pdf");
    expect(controller.state.exportIncludeImages).toBe(false);
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);
    controller.closeModal();
    await controller.openModal({ kind: "export-report", view: "ranking" });
    expect(controller.state.reportFormat).toBe("pdf");
    expect(controller.state.exportIncludeImages).toBe(false);
    controller.closeModal();
    controller.state.active = null;
    await controller.openModal({ kind: "export-report", view: "ranking" });
    await controller.exportReport();
    expect(controller.state.modal).toBeNull();
    expect(api.reportImages).not.toHaveBeenCalled();
    expect(api.saveReport).not.toHaveBeenCalled();
  });

  it("saves the full AND-filtered ranking in authoritative order without reading images or changing data", async () => {
    const initial = list();
    initial.tags = [
      { id: 3, listId: 1, name: "共通" },
      { id: 4, listId: 1, name: "選択" },
    ];
    const template = initial.items[0]!;
    initial.items = [
      { ...template, id: 100, name: "除外する最高評価", rating: { mu: 50, sigma: 8 }, tagIds: [3] },
      ...Array.from({ length: 80 }, (_, index) => ({
        ...template,
        id: 99 - index,
        name: `出力項目_${String(index).padStart(3, "0")}`,
        rating: { mu: 30, sigma: 8 },
        tagIds: [3, 4],
        image: { path: `/private/images/${index}.png`, sourceUrl: "https://private.example/item" },
      })),
      { ...template, id: 101, name: "除外する最低評価", rating: { mu: 0, sigma: 8 }, tagIds: [4] },
    ];
    const before = structuredClone(initial);
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("ranking");
    controller.toggleTag(3);
    controller.toggleTag(4);
    await controller.openModal({ kind: "export-report", view: "ranking" });
    controller.setReportFormat("html");
    await controller.exportReport();

    const html = savedReportHtml(api);
    const positions = initial.items.slice(1, -1).map((item) => html.indexOf(item.name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).not.toContain("除外する");
    expect(html).not.toContain("/private/images");
    expect(html).not.toContain("private.example");
    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(1, initial.revision, []);
    expect(api.exportList).not.toHaveBeenCalled();
    expect(api.searchSettings).not.toHaveBeenCalled();
    expect(controller.state.active).toEqual(before);
    expect(controller.state.selectedTagIds).toEqual([3, 4]);
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.modal).toBeNull();
    expect(controller.state.notice).not.toBe("");
  });

  it("requests only filtered items with images using the captured list revision", async () => {
    const initial = list();
    initial.tags = [{ id: 3, listId: 1, name: "対象" }];
    const template = initial.items[0]!;
    initial.items = [
      {
        ...template,
        id: 42,
        name: "対象画像",
        tagIds: [3],
        image: { path: "/private/a.png", sourceUrl: "https://source.example/a" },
      },
      { ...template, id: 7, name: "対象画像なし", tagIds: [3] },
      {
        ...template,
        id: 99,
        name: "対象外画像",
        tagIds: [],
        image: { path: "/private/b.png", sourceUrl: null },
      },
    ];
    const api = backend(initial);
    api.reportImages.mockResolvedValueOnce({ "42": reportPng });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("ranking");
    controller.toggleTag(3);
    await controller.openModal({ kind: "export-report", view: "ranking" });
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);
    await controller.exportReport();

    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(1, initial.revision, [42]);
    const html = savedReportHtml(api);
    expect(html).toContain(reportPng);
    expect(html).toContain("対象画像なし");
    expect(html).not.toContain("対象外画像");
    expect(html).not.toContain("/private/");
    expect(html).not.toContain("source.example");
  });

  it("validates the revision without requesting image IDs when matching items have no images", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("tier");
    await controller.openModal({ kind: "export-report", view: "tier" });
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);
    await controller.exportReport();
    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(1, list().revision, []);
    expect(savedReportHtml(api)).toContain("項目1");
  });

  it.each([
    ["ranking", false],
    ["ranking", true],
    ["tier", false],
    ["tier", true],
  ] as const)(
    "rejects an outdated image-free %s report with image opt-in %s and exports only after reload",
    async (view, includeImages) => {
      const initial = list();
      const current = {
        ...initial,
        revision: initial.revision + 1,
        items: [{ ...initial.items[1]!, name: "別窓で更新された項目" }],
      };
      const api = backend(initial);
      const stale = "リストが更新されています。ランキングを読み直して再試行してください。";
      api.reportImages.mockRejectedValueOnce(stale);
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.navigate(view);
      await controller.openModal({ kind: "export-report", view });
      controller.setReportFormat("html");
      controller.setExportIncludeImages(includeImages);

      await controller.exportReport();
      expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(1, initial.revision, []);
      expect(api.saveReport).not.toHaveBeenCalled();
      expect(controller.state.error).toBe(stale);
      expect(controller.state.modal).toEqual({ kind: "export-report", view });
      expect(controller.state.active).toEqual(initial);

      api.getList.mockResolvedValueOnce(current);
      await controller.selectList(1);
      await controller.navigate(view);
      await controller.openModal({ kind: "export-report", view });
      controller.setReportFormat("html");
      await controller.exportReport();
      expect(api.reportImages).toHaveBeenLastCalledWith(1, current.revision, []);
      expect(api.saveReport).toHaveBeenCalledOnce();
      const html = savedReportHtml(api);
      expect(html).toContain("別窓で更新された項目");
      expect(html).not.toContain("項目1");
      expect(controller.state.error).toBe("");
    },
  );

  it("keeps native save cancellation and failures retryable with the selected options", async () => {
    const initial = list();
    const api = backend(initial);
    api.saveReport.mockResolvedValueOnce(false).mockRejectedValueOnce("保存できません。");
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("ranking");
    await controller.openModal({ kind: "export-report", view: "ranking" });
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);

    await controller.exportReport();
    expect(controller.state.modal).toEqual({ kind: "export-report", view: "ranking" });
    expect(controller.state.notice).toBe("");
    expect(controller.state.error).toBe("");
    await controller.exportReport();
    expect(controller.state.error).toBe("保存できません。");
    expect(controller.state.reportFormat).toBe("html");
    expect(controller.state.exportIncludeImages).toBe(true);
    expect(controller.state.active).toEqual(initial);
    await controller.exportReport();
    expect(api.saveReport.mock.calls.map(([format]) => format)).toEqual(["html", "html", "html"]);
    expect(controller.state.error).toBe("");
    expect(controller.state.modal).toBeNull();
    expect(controller.state.notice).not.toBe("");
  });

  it("retains image options and skips saving after a native image failure, then retries", async () => {
    const initial = list();
    initial.items[0]!.image = { path: "/private/picked.png", sourceUrl: null };
    const api = backend(initial);
    api.reportImages
      .mockRejectedValueOnce("画像を読み取れません。")
      .mockResolvedValueOnce({ "11": reportPng });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("ranking");
    await controller.openModal({ kind: "export-report", view: "ranking" });
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);
    await controller.exportReport();
    expect(api.saveReport).not.toHaveBeenCalled();
    expect(controller.state.error).toBe("画像を読み取れません。");
    expect(controller.state.exportIncludeImages).toBe(true);
    expect(controller.state.modal?.kind).toBe("export-report");
    await controller.exportReport();
    expect(api.reportImages).toHaveBeenCalledTimes(2);
    expect(api.saveReport).toHaveBeenCalledOnce();
    expect(controller.state.error).toBe("");
  });

  it("gates dismissal, navigation, filters, options, and duplicate submits while images are pending", async () => {
    const initial = list();
    initial.tags = [{ id: 3, listId: 1, name: "対象" }];
    initial.items[0]!.tagIds = [3];
    initial.items[0]!.image = { path: "/private/picked.png", sourceUrl: null };
    const api = backend(initial);
    let finish!: () => void;
    api.reportImages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ "11": reportPng });
        }),
    );
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("tier");
    controller.toggleTag(3);
    await controller.openModal({ kind: "export-report", view: "tier" });
    controller.setReportFormat("html");
    controller.setExportIncludeImages(true);
    const pending = controller.exportReport();
    expect(controller.state.busy).toBe(true);
    controller.closeModal();
    controller.toggleTag(3);
    controller.setReportFormat("pdf");
    controller.setExportIncludeImages(false);
    await controller.navigate("ranking");
    await controller.openModal({ kind: "create-list" });
    await controller.exportReport();
    expect(controller.state.modal).toEqual({ kind: "export-report", view: "tier" });
    expect(controller.state.view).toBe("tier");
    expect(controller.state.reportFormat).toBe("html");
    expect(controller.state.exportIncludeImages).toBe(true);
    expect(controller.state.selectedTagIds).toEqual([3]);
    expect(api.reportImages).toHaveBeenCalledExactlyOnceWith(1, initial.revision, [11]);
    expect(api.saveReport).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(api.saveReport).toHaveBeenCalledOnce();
    expect(savedReportHtml(api)).toContain(reportPng);
    expect(savedReportHtml(api)).not.toContain("項目2");
    expect(controller.state.busy).toBe(false);
  });

  it("preserves the saved answer and undo eligibility through a successful report", async () => {
    const { api, controller, saved, restored } = await answeredComparison();
    await controller.navigate("ranking");
    const active = controller.state.active;
    const summaries = structuredClone(controller.state.lists);
    const reads = api.getList.mock.calls.length;
    await controller.openModal({ kind: "export-report", view: "ranking" });
    controller.setReportFormat("html");
    await controller.exportReport();
    expect(controller.state.active).toBe(active);
    expect(controller.state.active?.revision).toBe(saved.revision);
    expect(controller.state.lists).toEqual(summaries);
    expect(controller.state.canUndoAnswer).toBe(true);
    expect(api.getList).toHaveBeenCalledTimes(reads);
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(saved.id, saved.revision);
    expect(controller.state.active).toEqual(restored);
  });
});

describe("portable list transfer", () => {
  it("requires an export modal and defaults images off whenever it opens", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.exportList();
    expect(api.exportList).not.toHaveBeenCalled();

    await controller.openModal({ kind: "export-list", listId: 1 });
    expect(controller.state.exportIncludeImages).toBe(false);
    controller.setExportIncludeImages(true);
    controller.closeModal();
    await controller.openModal({ kind: "export-list", listId: 1 });
    expect(controller.state.exportIncludeImages).toBe(false);
    await controller.exportList();
    expect(api.exportList).toHaveBeenCalledExactlyOnceWith(1, false);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.notice).toBe("リストをエクスポートしました。");
  });

  it("retains explicit image selection after native save cancellation or an export error", async () => {
    const initial = list();
    const api = backend(initial);
    api.exportList.mockResolvedValueOnce(false).mockRejectedValueOnce("保存に失敗しました。");
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "export-list", listId: 1 });
    controller.setExportIncludeImages(true);

    await controller.exportList();
    expect(controller.state.modal?.kind).toBe("export-list");
    expect(controller.state.notice).toBe("");
    expect(controller.state.error).toBe("");
    await controller.exportList();
    expect(controller.state.error).toBe("保存に失敗しました。");
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.exportIncludeImages).toBe(true);
    await controller.exportList();
    expect(api.exportList.mock.calls).toEqual([
      [1, true],
      [1, true],
      [1, true],
    ]);
    expect(controller.state.error).toBe("");
    expect(controller.state.modal).toBeNull();
  });

  it.each(["export", "import"] as const)(
    "gates %s writes and dismissal while a native operation is pending",
    async (operation) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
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
      await controller.openModal(
        operation === "export" ? { kind: "export-list", listId: 1 } : { kind: "import-list" },
      );
      const run = () =>
        operation === "export" ? controller.exportList() : controller.importList();
      const pending = run();
      expect(controller.state.busy).toBe(true);
      controller.closeModal();
      controller.setExportIncludeImages(true);
      await controller.navigate("ranking");
      await controller.openModal({ kind: "create-list" });
      await run();
      expect(controller.state.modal?.kind).toBe(`${operation}-list`);
      expect(controller.state.exportIncludeImages).toBe(false);
      expect(controller.state.view).toBe("items");
      expect(operation === "export" ? api.exportList : api.importList).toHaveBeenCalledTimes(1);
      if (!finish) throw new Error("Native operation did not start");
      finish();
      await pending;
      expect(controller.state.busy).toBe(false);
    },
  );

  it("leaves comparison, draft, and active list unchanged when import is cancelled or invalid", async () => {
    const initial = list();
    const api = backend(initial);
    api.importList
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("対応していないファイルです。"));
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.startComparison();
    const pair = controller.state.pair;
    controller.state.drafts.items = "追加途中";
    await controller.openModal({ kind: "import-list" });
    await controller.importList();
    expect(controller.state.error).toBe("");
    expect(controller.state.notice).toBe("");
    await controller.importList();
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.pair).toEqual(pair);
    expect(controller.state.drafts.items).toBe("追加途中");
    expect(controller.state.view).toBe("compare");
    expect(controller.state.modal?.kind).toBe("import-list");
    expect(controller.state.error).toBe("対応していないファイルです。");
  });

  it("opens an imported list with tags and images and clears state from the old list", async () => {
    const initial = { ...list(), tags: [{ id: 1, listId: 1, name: "以前" }] };
    const imported: ListState = {
      ...list(3),
      tags: [{ id: 2, listId: 3, name: "輸入" }],
      items: list(3).items.map((item) => ({
        ...item,
        tagIds: [2],
        image: { path: "imported.png", sourceUrl: null },
      })),
    };
    const api = backend(initial);
    api.importList.mockResolvedValueOnce(imported);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.toggleTag(1);
    controller.state.drafts.items = "古い項目の下書き";
    controller.state.drafts.query = "古い検索";
    await controller.startComparison();
    await controller.openModal({ kind: "import-list" });
    api.listSummaries.mockResolvedValueOnce([summary(initial), summary(imported)]);
    await controller.importList();
    expect(api.importList).toHaveBeenCalledExactlyOnceWith();
    expect(controller.state.active).toEqual(imported);
    expect(controller.state.lists).toEqual([summary(initial), summary(imported)]);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.pair).toBeNull();
    expect(controller.state.selectedTagIds).toEqual([]);
    expect(controller.state.view).toBe("items");
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.drafts.query).toBe("");
    expect(controller.state.notice).toBe("新しいリストとしてインポートしました。");
    expect(controller.state.error).toBe("");
  });

  it("keeps a committed imported list usable if refreshing the sidebar fails", async () => {
    const initial = list();
    const imported = list(3);
    const api = backend(initial);
    api.importList.mockResolvedValueOnce(imported);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "import-list" });
    api.listSummaries.mockRejectedValueOnce(new Error("一覧を取得できません。"));
    await controller.importList();
    expect(controller.state.active).toEqual(imported);
    expect(controller.state.lists).toContainEqual(summary(initial));
    expect(controller.state.lists).toContainEqual(summary(imported));
    expect(controller.state.modal).toBeNull();
    expect(controller.state.notice).toBe("新しいリストとしてインポートしました。");
    expect(controller.state.error).toBe(
      "インポート後のリスト一覧を更新できませんでした: 一覧を取得できません。",
    );
    await controller.importList();
    expect(api.importList).toHaveBeenCalledTimes(1);
  });

  it("imports into an empty app without creating or modifying another list", async () => {
    const imported = list(3);
    const api = backend();
    api.listSummaries.mockResolvedValueOnce([]);
    api.importList.mockResolvedValueOnce(imported);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "import-list" });
    api.listSummaries.mockResolvedValueOnce([summary(imported)]);
    await controller.importList();
    expect(controller.state.active).toEqual(imported);
    expect(api.createList).not.toHaveBeenCalled();
    expect(api.deleteList).not.toHaveBeenCalled();
  });
});

describe("tag management", () => {
  it("accepts 30 Unicode characters after trimming and rejects a longer new tag", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "tags" });
    const validName = `${"あ".repeat(29)}😀`;
    controller.state.tagDraft = ` ${validName} `;
    await controller.saveTag();
    expect(api.createTag).toHaveBeenCalledExactlyOnceWith(1, validName, undefined);

    const tooLong = `${"あ".repeat(30)}😀`;
    controller.state.tagDraft = tooLong;
    await controller.saveTag();
    expect(api.createTag).toHaveBeenCalledTimes(1);
    expect(controller.state.error).toBe("タグ名は30文字以内にしてください。");
    expect(controller.state.tagDraft).toBe(tooLong);
  });

  it("rejects a longer tag rename without calling the backend", async () => {
    const initial = { ...list(), tags: [{ id: 3, listId: 1, name: "以前" }] };
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "tags" });
    controller.editTag(3);
    const tooLong = `${"い".repeat(30)}😀`;
    controller.state.tagDraft = tooLong;

    await controller.saveTag();

    expect(api.renameTag).not.toHaveBeenCalled();
    expect(controller.state.error).toBe("タグ名は30文字以内にしてください。");
    expect(controller.state.tagDraft).toBe(tooLong);
  });

  it("creates a tag for the open item and persists multi-tag assignment", async () => {
    const initial = list();
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "tags", itemId: 11 });
    controller.state.tagDraft = " 好き ";
    const created: ListState = {
      ...initial,
      tags: [
        { id: 1, listId: 1, name: "好き" },
        { id: 2, listId: 1, name: "果物" },
      ],
      items: initial.items.map((item) => (item.id === 11 ? { ...item, tagIds: [1] } : item)),
    };
    api.createTag.mockResolvedValueOnce(created);
    await controller.saveTag();
    expect(api.createTag).toHaveBeenCalledExactlyOnceWith(1, "好き", 11);
    expect(controller.state.modal).toEqual({ kind: "tags", itemId: 11 });
    const assigned: ListState = {
      ...created,
      items: created.items.map((item) => (item.id === 11 ? { ...item, tagIds: [1, 2] } : item)),
    };
    api.setItemTag.mockResolvedValueOnce(assigned);
    await controller.toggleItemTag(2, true);
    expect(api.setItemTag).toHaveBeenCalledExactlyOnceWith(1, 11, 2, true);
    expect(controller.state.active).toEqual(assigned);
  });

  it.each([undefined, 11])(
    "reloads tags after another instance creates the same name (itemId=%s)",
    async (itemId) => {
      const initial = list();
      const refreshed = {
        ...initial,
        tags: [{ id: 3, listId: 1, name: "好き" }],
      };
      const api = backend(initial);
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      const modal =
        itemId === undefined ? ({ kind: "tags" } as const) : ({ kind: "tags", itemId } as const);
      await controller.openModal(modal);
      controller.state.tagDraft = "好き";
      api.createTag.mockRejectedValueOnce(new Error("同じ名前のタグが既にあります。"));
      api.getList.mockResolvedValueOnce(refreshed);

      await controller.saveTag();

      expect(api.getList).toHaveBeenCalledTimes(2);
      expect(controller.state.active).toEqual(refreshed);
      expect(controller.state.modal).toEqual(modal);
      expect(controller.state.tagDraft).toBe("好き");
      expect(controller.state.error).toBe("同じ名前のタグが既にあります。");
    },
  );

  it("reloads a concurrently deleted tag and clears the editor after a rename error", async () => {
    const initial = {
      ...list(),
      tags: [{ id: 3, listId: 1, name: "以前" }],
    };
    const refreshed = { ...initial, tags: [] };
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.toggleTag(3);
    await controller.openModal({ kind: "tags" });
    controller.editTag(3);
    controller.state.tagDraft = "新しい";
    api.renameTag.mockRejectedValueOnce(new Error("タグが見つかりません。"));
    api.getList.mockResolvedValueOnce(refreshed);

    await controller.saveTag();

    expect(api.getList).toHaveBeenCalledTimes(2);
    expect(controller.state.active).toEqual(refreshed);
    expect(controller.state.selectedTagIds).toEqual([]);
    expect(controller.state.tagEditingId).toBeNull();
    expect(controller.state.tagDraft).toBe("");
    expect(controller.state.error).toBe("タグが見つかりません。");
  });

  it("reloads a concurrently deleted tag after deletion or assignment fails", async () => {
    for (const action of ["delete", "assignment"] as const) {
      const initial = {
        ...list(),
        tags: [{ id: 3, listId: 1, name: "以前" }],
      };
      const refreshed = { ...initial, tags: [] };
      const api = backend(initial);
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.openModal({ kind: "tags", itemId: 11 });
      api.getList.mockResolvedValueOnce(refreshed);
      if (action === "delete") {
        api.deleteTag.mockRejectedValueOnce(new Error("タグが見つかりません。"));
        await controller.confirmTagDelete(3);
      } else {
        api.setItemTag.mockRejectedValueOnce(new Error("タグが見つかりません。"));
        await controller.toggleItemTag(3, true);
      }
      expect(controller.state.active).toEqual(refreshed);
      expect(controller.state.error).toBe("タグが見つかりません。");
    }
  });

  it("closes an item tag editor when a successful tag change returns without that item", async () => {
    const initial = {
      ...list(),
      tags: [{ id: 3, listId: 1, name: "以前" }],
    };
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "tags", itemId: 11 });
    controller.editTag(3);
    controller.state.tagDraft = "新しい";
    api.renameTag.mockResolvedValueOnce({
      ...initial,
      tags: [{ ...initial.tags[0]!, name: "新しい" }],
      items: initial.items.filter((item) => item.id !== 11),
    });

    await controller.saveTag();

    expect(controller.state.modal).toBeNull();
    expect(controller.state.tagEditingId).toBeNull();
    expect(controller.state.error).toBe("");
  });

  it("keeps selected tags after renaming and removes only the deleted selection", async () => {
    const initial: ListState = {
      ...list(),
      tags: [
        { id: 3, listId: 1, name: "以前" },
        { id: 4, listId: 1, name: "残す" },
      ],
      items: list().items.map((item) => ({ ...item, tagIds: [3, 4] })),
    };
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.toggleTag(3);
    controller.toggleTag(4);
    await controller.openModal({ kind: "tags" });
    controller.editTag(3);
    controller.state.tagDraft = "新しい";
    const renamed = {
      ...initial,
      tags: initial.tags.map((tag) => (tag.id === 3 ? { ...tag, name: "新しい" } : tag)),
    };
    api.renameTag.mockResolvedValueOnce(renamed);
    await controller.saveTag();
    expect(api.renameTag).toHaveBeenCalledExactlyOnceWith(1, 3, "新しい");
    expect(controller.state.selectedTagIds).toEqual([3, 4]);
    const deleted = {
      ...renamed,
      tags: renamed.tags.filter((tag) => tag.id !== 3),
      items: renamed.items.map((item) => ({ ...item, tagIds: [4] })),
    };
    api.deleteTag.mockResolvedValueOnce(deleted);
    await controller.confirmTagDelete(3);
    expect(api.deleteTag).toHaveBeenCalledExactlyOnceWith(1, 3);
    expect(controller.state.selectedTagIds).toEqual([4]);
  });

  it("toggles valid tags, keeps selections across pages, and ignores changes while busy", async () => {
    const initial = {
      ...list(),
      tags: [
        { id: 3, listId: 1, name: "好き" },
        { id: 4, listId: 1, name: "未割当" },
      ],
    };
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.selectedTagIds).toEqual([]);
    controller.toggleTag(3);
    controller.toggleTag(4);
    controller.toggleTag(999);
    expect(controller.state.selectedTagIds).toEqual([3, 4]);
    for (const view of ["ranking", "tier", "items", "ranking"] as const) {
      await controller.navigate(view);
      expect(controller.state.selectedTagIds).toEqual([3, 4]);
    }
    await controller.selectList(initial.id);
    expect(controller.state.selectedTagIds).toEqual([3, 4]);
    controller.toggleTag(3);
    expect(controller.state.selectedTagIds).toEqual([4]);
    let finish!: (value: ListState) => void;
    api.getList.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const loading = controller.selectList(initial.id);
    expect(controller.state.busy).toBe(true);
    controller.toggleTag(3);
    controller.toggleTag(4);
    expect(controller.state.selectedTagIds).toEqual([4]);
    finish(initial);
    await loading;
    controller.toggleTag(4);
    expect(controller.state.selectedTagIds).toEqual([]);
  });

  it("resets all selected tags when switching lists, even when tag IDs overlap", async () => {
    const first = {
      ...list(),
      tags: [
        { id: 3, listId: 1, name: "好き" },
        { id: 4, listId: 1, name: "甘い" },
      ],
    };
    const second = { ...list(2), tags: [{ id: 3, listId: 2, name: "別のタグ" }] };
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.toggleTag(3);
    controller.toggleTag(4);
    await controller.selectList(2);
    expect(controller.state.selectedTagIds).toEqual([]);
    controller.toggleTag(4);
    expect(controller.state.selectedTagIds).toEqual([]);
  });

  it("clears the selected tag when deleting the current list and loading another", async () => {
    const first = { ...list(), tags: [{ id: 3, listId: 1, name: "好き" }] };
    const second = { ...list(2), tags: [{ id: 3, listId: 2, name: "別のタグ" }] };
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.toggleTag(3);
    await controller.openModal({ kind: "delete-list", listId: 1 });
    api.listSummaries.mockResolvedValueOnce([summary(second)]);
    await controller.confirmDelete();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.selectedTagIds).toEqual([]);
  });
});

const mutationMethods = [
  "renameList",
  "deleteList",
  "addItems",
  "renameItem",
  "deleteItem",
  "setLocalImage",
  "setRemoteImage",
  "removeImage",
] as const;
type MutationMethod = (typeof mutationMethods)[number];

async function mutation(method: MutationMethod) {
  const initial = list();
  const api = backend(initial);
  const controller = new AppController(api, vi.fn());
  await controller.initialize();
  const candidate: ImageCandidate = {
    id: "https://example.org/image.png",
    title: "Image",
    previewUrl: "data:image/png;base64,AA==",
    sourceUrl: "https://example.org/",
  };
  controller.state.drafts.items = "bulk draft";
  switch (method) {
    case "renameList":
      await controller.openModal({ kind: "rename-list", listId: 1 });
      controller.state.drafts.name = "new list name";
      break;
    case "deleteList":
      await controller.openModal({ kind: "delete-list", listId: 1 });
      break;
    case "renameItem":
      await controller.openModal({ kind: "rename-item", itemId: 11 });
      controller.state.drafts.name = "new item name";
      break;
    case "deleteItem":
      await controller.openModal({ kind: "delete-item", itemId: 11 });
      break;
    case "addItems":
      break;
    default:
      await controller.openModal({ kind: "image", itemId: 11 });
      controller.state.candidates = [candidate];
      controller.state.searched = true;
  }
  const run = () => {
    switch (method) {
      case "renameList":
      case "renameItem":
        return controller.saveName();
      case "deleteList":
      case "deleteItem":
        return controller.confirmDelete();
      case "addItems":
        return controller.addItems();
      case "setLocalImage":
        return controller.changeImage("local");
      case "setRemoteImage":
        return controller.changeImage(candidate);
      case "removeImage":
        return controller.changeImage("none");
    }
  };
  return { initial, api, controller, run, candidate };
}

describe("mutations after concurrent deletion", () => {
  it.each([
    ["renameList", "remaining"],
    ["renameList", "empty"],
    ["setRemoteImage", "remaining"],
    ["setRemoteImage", "empty"],
  ] as const)(
    "reconciles a list deleted after successful %s to the %s state",
    async (method, destination) => {
      const { api, controller, run } = await mutation(method);
      api.listSummaries.mockResolvedValue(destination === "remaining" ? [summary(list(2))] : []);
      await run();
      expect(controller.state.active).toEqual(destination === "remaining" ? list(2) : null);
      expect(controller.state.lists.map((entry) => entry.id)).toEqual(
        destination === "remaining" ? [2] : [],
      );
      expect(controller.state.pair).toBeNull();
      expect(controller.state.modal).toBeNull();
      expect(controller.state.candidates).toEqual([]);
      expect(controller.state.drafts.items).toBe("");
      expect(controller.state.error).toBe("リストが見つかりません。");
      expect(controller.state.busy).toBe(false);
    },
  );

  it("keeps a confirmed deleted list cleared if recovery fails after a successful mutation", async () => {
    const { api, controller, run } = await mutation("setRemoteImage");
    api.listSummaries
      .mockResolvedValueOnce([summary(list(2))])
      .mockRejectedValueOnce("一覧を読み込めません。");
    await run();
    expect(controller.state.active).toBeNull();
    expect(controller.state.pair).toBeNull();
    expect(controller.state.modal).toBeNull();
    expect(controller.state.candidates).toEqual([]);
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.lists).toEqual([summary(list(2))]);
    expect(controller.state.error).toBe("一覧を読み込めません。");
    await run();
    expect(api.setRemoteImage).toHaveBeenCalledOnce();
  });

  it.each(mutationMethods)("reconciles a missing list during %s", async (method) => {
    const { api, controller, run } = await mutation(method);
    api[method].mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    await run();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.lists.map((entry) => entry.id)).toEqual([2]);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.error).toBe("リストが見つかりません。");
    expect(controller.state.busy).toBe(false);
  });

  it.each(["renameItem", "deleteItem", "setLocalImage", "setRemoteImage", "removeImage"] as const)(
    "removes a stale item and reloads its still-valid list after %s",
    async (method) => {
      const { api, controller, initial, run } = await mutation(method);
      const current = { ...initial, revision: 5, items: initial.items.slice(1) };
      api[method].mockRejectedValueOnce("項目が見つかりません。");
      api.getList.mockResolvedValue(current);
      api.listSummaries.mockResolvedValue([summary(current)]);
      await run();
      expect(controller.state.active).toEqual(current);
      expect(controller.state.modal).toBeNull();
      expect(controller.state.pair).toBeNull();
      expect(controller.state.candidates).toEqual([]);
      expect(controller.state.searched).toBe(false);
      expect(controller.state.drafts.items).toBe("bulk draft");
      expect(controller.state.error).toBe("項目が見つかりません。");
      await run();
      expect(api[method]).toHaveBeenCalledOnce();
    },
  );

  it("keeps a deleted item removed if reloading the list also fails", async () => {
    const { api, controller, initial, run } = await mutation("setRemoteImage");
    initial.convergence.converged = true;
    api.setRemoteImage.mockRejectedValueOnce("項目が見つかりません。");
    api.getList.mockRejectedValueOnce("データベースを読み込めません。");
    await run();
    expect(controller.state.active?.items.map((item) => item.id)).toEqual([12]);
    expect(controller.state.active?.convergence.converged).toBe(false);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.candidates).toEqual([]);
    expect(controller.state.error).toBe("データベースを読み込めません。");
    await run();
    expect(api.setRemoteImage).toHaveBeenCalledOnce();
  });

  it("recovers if the list disappears while reloading a deleted item's list", async () => {
    const { api, controller, run } = await mutation("setRemoteImage");
    api.setRemoteImage.mockRejectedValueOnce("項目が見つかりません。");
    api.getList.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    await run();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.drafts.items).toBe("");
  });

  it.each(mutationMethods)("retains state for a transient %s failure", async (method) => {
    const { api, controller, initial, run } = await mutation(method);
    const modal = controller.state.modal;
    const candidates = controller.state.candidates;
    api[method].mockRejectedValueOnce("一時的に保存できません。");
    await run();
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.modal).toEqual(modal);
    expect(controller.state.candidates).toEqual(candidates);
    expect(controller.state.drafts.items).toBe("bulk draft");
    expect(controller.state.error).toBe("一時的に保存できません。");
  });
});

describe("explicit credential access", () => {
  it("does not read credentials on opening an image dialog until entering settings", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    expect(api.searchSettings).not.toHaveBeenCalled();
    expect(controller.state.settings).toBeNull();
    await controller.navigate("settings");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(api.searchImages).not.toHaveBeenCalled();
  });

  it.each([
    "sidebar",
    "create-list",
    "rename-list",
    "rename-item",
    "delete-list",
    "delete-item",
    "duplicate-list",
    "import-list",
    "export-list",
    "add-items",
    "local-image",
    "remove-image",
    "create-tag",
    "comparison",
    "answer",
  ] as const)("does not read credentials during the ordinary %s operation", async (operation) => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(api.searchSettings).not.toHaveBeenCalled();
    switch (operation) {
      case "sidebar":
        await controller.selectList(2);
        expect(api.getList).toHaveBeenLastCalledWith(2);
        break;
      case "create-list":
      case "rename-list":
      case "rename-item":
        await controller.openModal(
          operation === "rename-item"
            ? { kind: operation, itemId: 11 }
            : operation === "rename-list"
              ? { kind: operation, listId: 1 }
              : { kind: operation },
        );
        controller.state.drafts.name = "新しい名前";
        await controller.saveName();
        if (operation === "create-list") expect(api.createList).toHaveBeenCalledOnce();
        else if (operation === "rename-list") expect(api.renameList).toHaveBeenCalledOnce();
        else expect(api.renameItem).toHaveBeenCalledOnce();
        break;
      case "delete-list":
      case "delete-item":
        await controller.openModal(
          operation === "delete-item"
            ? { kind: operation, itemId: 11 }
            : { kind: operation, listId: 1 },
        );
        await controller.confirmDelete();
        expect(
          operation === "delete-list" ? api.deleteList : api.deleteItem,
        ).toHaveBeenCalledOnce();
        break;
      case "duplicate-list":
        await controller.duplicateList(1);
        expect(api.duplicateList).toHaveBeenCalledOnce();
        break;
      case "import-list":
      case "export-list":
        await controller.openModal(
          operation === "export-list" ? { kind: operation, listId: 1 } : { kind: operation },
        );
        if (operation === "import-list") await controller.importList();
        else {
          controller.setExportIncludeImages(true);
          await controller.exportList();
        }
        expect(
          operation === "import-list" ? api.importList : api.exportList,
        ).toHaveBeenCalledOnce();
        break;
      case "add-items":
        controller.state.drafts.items = "新しい項目";
        await controller.addItems();
        expect(api.addItems).toHaveBeenCalledExactlyOnceWith(1, ["新しい項目"]);
        break;
      case "local-image":
      case "remove-image":
        await controller.openModal({ kind: "image", itemId: 11 });
        await controller.changeImage(operation === "local-image" ? "local" : "none");
        expect(
          operation === "local-image" ? api.setLocalImage : api.removeImage,
        ).toHaveBeenCalledOnce();
        break;
      case "create-tag":
        await controller.openModal({ kind: "tags" });
        controller.state.tagDraft = "分類";
        await controller.saveTag();
        expect(api.createTag).toHaveBeenCalledExactlyOnceWith(1, "分類", undefined);
        break;
      case "comparison":
      case "answer":
        await controller.startComparison();
        expect(api.nextPair).toHaveBeenCalledOnce();
        if (operation === "answer") {
          await controller.answer("equal");
          expect(api.answer).toHaveBeenCalledOnce();
        }
        break;
    }
    expect(api.searchSettings).not.toHaveBeenCalled();
    expect(api.searchImages).not.toHaveBeenCalled();
    expect(api.autoRegisterImage).not.toHaveBeenCalled();
    expect(controller.state.settings).toBeNull();
    expect(controller.state.checkedProviders).toEqual([]);
  });

  it("requires the explicit status check to be in a credential-related screen", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.checkSearchSettings();
    await controller.navigate("ranking");
    await controller.checkSearchSettings();
    await controller.openModal({ kind: "create-list" });
    await controller.checkSearchSettings();
    expect(api.searchSettings).not.toHaveBeenCalled();
    controller.closeModal();
    await controller.navigate("settings");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
  });

  it("keeps unknown, unset and denied status distinct and retries on reopening settings", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.settings).toBeNull();
    expect(controller.state.checkedProviders).toEqual([]);
    await controller.navigate("settings");
    expect(controller.state.settings?.braveConfigured).toBe(false);
    expect(controller.state.settings?.errors?.brave).toBeUndefined();
    expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
    api.searchSettings.mockRejectedValueOnce(new Error("OSでアクセスが拒否されました。"));
    await controller.checkSearchSettings();
    expect(controller.state.settings?.errors).toEqual({
      brave: "OSでアクセスが拒否されました。",
      openai: "OSでアクセスが拒否されました。",
    });
    expect(controller.availableBulkProviders()).toEqual([]);
    await controller.navigate("items");
    await controller.startComparison();
    await controller.answer("equal");
    expect(api.answer).toHaveBeenCalledOnce();
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    await controller.navigate("settings");
    expect(api.searchSettings).toHaveBeenCalledTimes(3);
    expect(controller.state.settings?.errors?.brave).toBeUndefined();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("allows local image selection and its cancellation after a denied credential check", async () => {
    const initial = list();
    const api = backend(initial);
    api.searchSettings.mockRejectedValueOnce(new Error("アクセスをキャンセルしました。"));
    api.setLocalImage.mockResolvedValueOnce(null);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    expect(controller.state.settings?.errors?.brave).toBe("アクセスをキャンセルしました。");
    await controller.changeImage("local");
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 11 });
    expect(controller.state.busy).toBe(false);
    await controller.changeImage("local");
    expect(api.setLocalImage).toHaveBeenCalledTimes(2);
    expect(controller.state.modal).toBeNull();
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(api.searchImages).not.toHaveBeenCalled();
  });

  it("opens bulk registration without reading keys and waits for an explicit successful check", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      verifiedProviders: ["openai"] as SearchProvider[],
      braveConfigured: false,
      ...catalog,
      openaiConfigured: true,
      defaultProvider: "openai",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.openBulkImages();
    expect(controller.state.modal).toEqual({ kind: "bulk-image" });
    expect(controller.state.bulkProvider).toBeNull();
    expect(api.searchSettings).not.toHaveBeenCalled();
    await controller.runBulkImages();
    expect(api.autoRegisterImage).not.toHaveBeenCalled();
    await controller.checkSearchSettings();
    expect(controller.state.bulkProvider).toBe("openai");
    await controller.runBulkImages();
    expect(api.autoRegisterImage.mock.calls).toEqual([
      [1, 11, "openai"],
      [1, 12, "openai"],
    ]);
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.state.bulkRun?.done).toBe(2);
  });

  it("does not offer bulk registration when all items already have images", async () => {
    const initial = list();
    initial.items = initial.items.map((item) => ({
      ...item,
      image: { path: "fixture.png", sourceUrl: null },
    }));
    const api = backend(initial);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.openBulkImages();
    expect(controller.state.modal).toBeNull();
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it.each(["unknown", "unset", "error"] as const)(
    "does not invoke image search when the selected provider is %s",
    async (status) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.openModal({ kind: "image", itemId: 11 });
      if (status !== "unknown") {
        api.searchSettings.mockResolvedValueOnce({
          ...openAiSettings,
          braveConfigured: status === "error",
          defaultProvider: "brave",
          ...(status === "error" ? { errors: { brave: "アクセスが拒否されました。" } } : {}),
        });
        await controller.checkSearchSettings();
      }
      await controller.searchImages();
      expect(api.searchImages).not.toHaveBeenCalled();
      expect(api.searchSettings).toHaveBeenCalledTimes(status === "unknown" ? 0 : 1);
      expect(controller.state.busy).toBe(false);
    },
  );
});

describe("image search validation", () => {
  it("rejects whitespace-only queries without a request and permits correction", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    controller.state.drafts.query = " \t　 ";
    await controller.searchImages();
    expect(controller.state.error).toBe("検索語は1〜400文字、50語以内で入力してください。");
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 11 });
    expect(controller.state.drafts.query).toBe(" \t　 ");
    expect(controller.state.busy).toBe(false);
    expect(api.searchImages).not.toHaveBeenCalled();
    controller.state.drafts.query = "  修正した検索語  ";
    await controller.searchImages();
    expect(api.searchImages).toHaveBeenCalledExactlyOnceWith("brave", "修正した検索語");
    expect(controller.state.error).toBe("");
    expect(controller.state.searched).toBe(true);
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 11 });
  });
});

describe("settings navigation", () => {
  it.each(["success", "failure"] as const)(
    "requires an explicit retry after cancelling list creation and ignores the abandoned %s",
    async (outcome) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      controller.state.drafts.items = "unsaved item";
      controller.state.drafts.braveKey = "unsaved key";
      let finishOld: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishOld = () => {
              if (outcome === "success") {
                resolve({
                  ...openAiSettings,
                  verifiedProviders: ["brave"] as SearchProvider[],
                  braveConfigured: true,
                  defaultProvider: "brave",
                });
              } else reject(new Error("abandoned settings read failed"));
            };
          }),
      );
      const abandoned = controller.navigate("settings");
      await controller.openModal({ kind: "create-list" });
      const settings = {
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        defaultProvider: "openai" as const,
      };
      let finishCurrent: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCurrent = () => resolve(settings);
          }),
      );
      controller.closeModal();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      const retry = controller.checkSearchSettings();
      expect(controller.state.modal).toBeNull();
      expect(controller.state.view).toBe("settings");
      finishOld();
      await abandoned;
      await vi.waitFor(() => expect(api.searchSettings).toHaveBeenCalledTimes(2));
      expect(controller.state.busy).toBe(true);
      expect(controller.state.readPending).toBe("settings");
      expect(controller.state.settings).toBeNull();
      expect(controller.state.error).toBe("");
      finishCurrent();
      await retry;
      expect(controller.state.settings).toEqual(settings);
      expect(controller.state.provider).toBe("openai");
      expect(controller.state.drafts.items).toBe("unsaved item");
      expect(controller.state.drafts.braveKey).toBe("unsaved key");
    },
  );

  it.each(["success", "failure"] as const)(
    "retries a failed settings read after cancelling list creation (retry %s)",
    async (outcome) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      api.searchSettings.mockRejectedValueOnce(new Error("initial settings read failed"));
      await controller.navigate("settings");
      expect(controller.state.settings?.errors).toEqual({
        brave: "initial settings read failed",
        openai: "initial settings read failed",
      });
      await controller.openModal({ kind: "create-list" });
      if (outcome === "failure") {
        api.searchSettings.mockRejectedValueOnce(new Error("retry settings read failed"));
      }
      controller.closeModal();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      await controller.checkSearchSettings();
      expect(api.searchSettings).toHaveBeenCalledTimes(2);
      expect(controller.state.modal).toBeNull();
      expect(controller.state.view).toBe("settings");
      expect(controller.state.error).toBe(
        outcome === "failure" ? "retry settings read failed" : "",
      );
      expect(controller.state.settings?.errors?.brave).toBe(
        outcome === "failure" ? "retry settings read failed" : undefined,
      );
      await controller.selectList(1);
      expect(controller.state.view).toBe("items");
      expect(controller.state.busy).toBe(false);
    },
  );

  it.each([
    ["success", "screen"],
    ["failure", "screen"],
    ["success", "write"],
    ["failure", "write"],
  ] as const)(
    "ignores an explicit post-write confirmation %s after leaving settings for another %s",
    async (outcome, destination) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.navigate("settings");
      let finishOld: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishOld = () => {
              if (outcome === "success") {
                resolve({
                  ...openAiSettings,
                  braveConfigured: false,
                  defaultProvider: "brave",
                });
              } else reject(new Error("old post-write refresh failed"));
            };
          }),
      );
      controller.editSearchSetting("brave", "saved-key");
      await controller.flushSettings();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      const checking = controller.checkSearchSettings();
      expect(controller.state.settings?.braveConfigured).toBe(true);
      await controller.navigate(destination === "screen" ? "ranking" : "items");
      expect(controller.state.view).toBe(destination === "screen" ? "ranking" : "items");
      expect(controller.state.busy).toBe(false);
      let finishNew: () => void = () => {};
      let current: Promise<void> | undefined;
      if (destination === "write") {
        controller.state.drafts.items = "new item";
        api.addItems.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishNew = () => resolve(list());
            }),
        );
        current = controller.addItems();
      }
      finishOld();
      await checking;
      expect(controller.state.busy).toBe(destination === "write");
      expect(controller.state.settings?.braveConfigured).toBe(true);
      expect(controller.state.error).toBe("");
      if (current) {
        expect(controller.state.drafts.items).toBe("new item");
        finishNew();
        await current;
        expect(controller.state.busy).toBe(false);
        expect(controller.state.drafts.items).toBe("");
      }
    },
  );

  it("allows leaving settings while credentials are still being read", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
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
    expect(controller.state.view).toBe("settings");
    await controller.navigate("ranking");
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.busy).toBe(false);
    finish();
    await reading;
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.settings).toBeNull();
    expect(controller.state.provider).toBe("brave");
  });

  it.each([
    ["success", "read"],
    ["failure", "read"],
    ["success", "write"],
    ["failure", "write"],
  ] as const)(
    "ignores an abandoned settings %s while a newer %s remains pending",
    async (outcome, operation) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      let finishOld: () => void = () => {};
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishOld = () => {
              if (outcome === "success") {
                resolve({
                  ...openAiSettings,
                  verifiedProviders: ["brave"] as SearchProvider[],
                  braveConfigured: true,
                  defaultProvider: "brave",
                });
              } else reject(new Error("old credential read failed"));
            };
          }),
      );
      const abandoned = controller.navigate("settings");
      let finishNew: () => void = () => {};
      const pending = new Promise<void>((resolve) => {
        finishNew = resolve;
      });
      const currentSettings = {
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        defaultProvider: "openai" as const,
      };
      let current: Promise<void>;
      if (operation === "read") {
        await controller.navigate("items");
        api.searchSettings.mockImplementationOnce(async () => {
          await pending;
          return currentSettings;
        });
        current = controller.navigate("settings");
      } else {
        await controller.openModal({ kind: "create-list" });
        controller.state.drafts.name = "new list";
        api.createList.mockImplementationOnce(async () => {
          await pending;
          return list(3);
        });
        api.listSummaries.mockResolvedValue([summary(list(3))]);
        current = controller.saveName();
      }
      finishOld();
      await abandoned;
      expect(controller.state.busy).toBe(true);
      expect(controller.state.settings).toBeNull();
      expect(controller.state.provider).toBe("brave");
      expect(controller.state.error).toBe("");
      expect(controller.state.notice).toBe("");
      if (operation === "write") {
        await controller.navigate("ranking");
        controller.closeModal();
        expect(controller.state.view).toBe("settings");
        expect(controller.state.modal).toEqual({ kind: "create-list" });
      }
      finishNew();
      await current;
      expect(controller.state.busy).toBe(false);
      expect(controller.state.error).toBe("");
      if (operation === "read") {
        expect(controller.state.settings).toEqual(currentSettings);
        expect(controller.state.provider).toBe("openai");
      } else {
        expect(controller.state.active?.id).toBe(3);
        expect(controller.state.modal).toBeNull();
      }
    },
  );

  it("waits for a cancelled native settings worker before an explicit retry through its single slot", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    let occupied = false;
    let finish: () => void = () => {};
    api.searchSettings.mockImplementation(() => {
      if (occupied)
        return Promise.reject("検索設定の読み込みが実行中です。少し待ってから再試行してください。");
      occupied = true;
      return new Promise((resolve) => {
        finish = () => {
          occupied = false;
          resolve({
            ...openAiSettings,
            verifiedProviders: ["brave"] as SearchProvider[],
            braveConfigured: true,
            defaultProvider: "brave",
          });
        };
      });
    });
    const reading = controller.navigate("settings");
    await controller.navigate("settings");
    await controller.navigate("settings");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    await controller.openModal({ kind: "create-list" });
    controller.closeModal();
    expect(controller.state.readPending).toBeNull();
    expect(api.searchSettings).toHaveBeenCalledOnce();
    const retry = controller.checkSearchSettings();
    expect(controller.state.readPending).toBe("settings");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    finish();
    await reading;
    await vi.waitFor(() => expect(api.searchSettings).toHaveBeenCalledTimes(2));
    expect(controller.state.settings).toBeNull();
    expect(controller.state.busy).toBe(true);
    expect(controller.state.error).toBe("");
    finish();
    await retry;
    expect(controller.state.settings?.braveConfigured).toBe(true);
    expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
    expect(controller.state.error).toBe("");
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
  });

  it("discards a queued settings retry after starting a list write without releasing its busy state", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    let finishRead: () => void = () => {};
    api.searchSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = () =>
            resolve({
              ...openAiSettings,
              verifiedProviders: ["brave"] as SearchProvider[],
              braveConfigured: true,
              defaultProvider: "brave",
            });
        }),
    );
    const reading = controller.navigate("settings");
    await controller.openModal({ kind: "create-list" });
    controller.closeModal();
    const queued = controller.checkSearchSettings();
    await controller.openModal({ kind: "create-list" });
    controller.state.drafts.name = "new list";
    let finishWrite: () => void = () => {};
    api.createList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(list());
        }),
    );
    const writing = controller.saveName();
    finishRead();
    await reading;
    await queued;
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.state.settings).toBeNull();
    expect(controller.state.busy).toBe(true);
    expect(controller.state.modal).toEqual({ kind: "create-list" });
    expect(controller.state.error).toBe("");
    finishWrite();
    await writing;
    expect(controller.state.busy).toBe(false);
    expect(controller.state.modal).toBeNull();
  });
});

describe("unchanged names", () => {
  it.each([
    ["rename-list", false],
    ["rename-list", true],
    ["rename-item", false],
    ["rename-item", true],
  ] as const)(
    "closes %s without a mutation when its trimmed name is unchanged (padding=%s)",
    async (kind, padding) => {
      const { api, controller, initial } = await comparison();
      const pair = controller.state.pair;
      const summaries = controller.state.lists;
      const summaryReads = api.listSummaries.mock.calls.length;
      controller.state.drafts.items = "unsaved items";
      await controller.openModal(
        kind === "rename-list" ? { kind, listId: 1 } : { kind, itemId: 11 },
      );
      if (padding) controller.state.drafts.name = `　 ${controller.state.drafts.name} \t`;
      await controller.saveName();
      expect(api.renameList).not.toHaveBeenCalled();
      expect(api.renameItem).not.toHaveBeenCalled();
      expect(api.listSummaries).toHaveBeenCalledTimes(summaryReads);
      expect(controller.state.modal).toBeNull();
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.pair).toEqual(pair);
      expect(controller.state.view).toBe("compare");
      expect(controller.state.lists).toEqual(summaries);
      expect(controller.state.drafts.items).toBe("unsaved items");
      expect(controller.state.busy).toBe(false);
      expect(controller.state.error).toBe("");
    },
  );
});

describe("credential mutation acknowledgments", () => {
  it.each(["brave", "openai"] as const)(
    "rejects a whitespace-only %s key without changing credentials and permits correction",
    async (provider) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      const field = provider === "brave" ? "braveKey" : "openaiKey";
      controller.editSearchSetting(provider, " \t　 ");
      await controller.flushSettings();
      expect(controller.state.settingErrors[provider]).toBe("APIキーの形式が正しくありません。");
      expect(controller.state.drafts[field]).toBe(" \t　 ");
      expect(controller.state.busy).toBe(false);
      expect(api.setApiKey).not.toHaveBeenCalled();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      controller.editSearchSetting(provider, " saved-key ");
      await controller.flushSettings();
      expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith(provider, "saved-key");
      expect(controller.state.error).toBe("");
      expect(controller.state.drafts[field]).toBe("");
      expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
      expect(api.searchSettings).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "clears the acknowledged provider error without another credential read (remove=%s)",
    async (remove) => {
      const api = backend();
      api.searchSettings.mockResolvedValueOnce({
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        defaultProvider: "openai",
        errors: { brave: "old read error" },
      });
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      api.searchSettings.mockRejectedValueOnce(new Error("unexpected refresh"));
      controller.editSearchSetting("brave", remove ? "" : "saved-key");
      await controller.flushSettings();
      expect(controller.state.settings?.errors?.brave).toBeUndefined();
      expect(controller.state.settings?.braveConfigured).toBe(!remove);
      expect(controller.state.settings?.openaiConfigured).toBe(true);
      expect(controller.state.checkedProviders).toEqual(
        expect.arrayContaining(["brave", "openai"]),
      );
      expect(controller.state.error).toBe("");
      expect(api.searchSettings).toHaveBeenCalledOnce();
    },
  );

  it.each(["brave", "openai"] as const)(
    "preserves an acknowledged %s key across a later explicit partial read failure",
    async (provider) => {
      const api = backend();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        braveConfigured: false,
        defaultProvider: "brave",
        errors: { [provider]: "keyring read failed" },
      });
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.navigate("settings");
      const configured = provider === "brave" ? "braveConfigured" : "openaiConfigured";
      expect(controller.state.settings?.[configured]).toBe(false);
      expect(controller.state.checkedProviders).not.toContain(provider);
      controller.editSearchSetting(provider, "saved-key");
      await controller.flushSettings();
      expect(controller.state.settings?.[configured]).toBe(true);
      expect(controller.availableBulkProviders()).not.toContain(provider);
      expect(controller.state.settings?.errors?.[provider]).toBeUndefined();
      expect(controller.state.connectionErrors[provider]).toBeUndefined();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      await controller.openModal({ kind: "image", itemId: 11 });
      expect(api.searchSettings).toHaveBeenCalledOnce();
      await controller.checkSearchSettings();
      expect(controller.state.settings?.[configured]).toBe(true);
      expect(controller.availableBulkProviders()).not.toContain(provider);
      expect(controller.state.settings?.errors?.[provider]).toBe("keyring read failed");
      await controller.searchImages();
      expect(api.searchImages).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["brave", false, true, false, "brave"],
    ["brave", true, false, false, "brave"],
    ["openai", false, false, true, "brave"],
    ["openai", true, false, false, "brave"],
  ] as const)(
    "acknowledges successful %s key changes without reading the unchecked peer (remove=%s)",
    async (provider, remove, braveConfigured, openaiConfigured, defaultProvider) => {
      const api = backend();
      api.searchSettings.mockRejectedValue(new Error("credential read failed"));
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      expect(controller.state.checkedProviders).toEqual([]);
      const field = provider === "brave" ? "braveKey" : "openaiKey";
      controller.editSearchSetting(provider, remove ? "" : "saved-key");
      await controller.flushSettings();
      expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith(provider, remove ? "" : "saved-key");
      expect(controller.state.settings).toEqual({
        ...openAiSettings,
        braveConfigured,
        openaiConfigured,
        defaultProvider,
        errors: { [provider === "brave" ? "openai" : "brave"]: "credential read failed" },
      });
      expect(controller.state.checkedProviders).toEqual([provider]);
      expect(controller.availableBulkProviders()).toEqual([]);
      expect(controller.state.drafts[field]).toBe("");
      expect(controller.state.notice).toBe(remove ? "APIキーを削除しました。" : "");
      expect(controller.state.error).toBe("");
      expect(controller.state.busy).toBe(false);
      expect(api.searchSettings).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["brave", false, "brave"],
    ["brave", true, "brave"],
    ["openai", false, "brave"],
    ["openai", true, "brave"],
  ] as const)(
    "keeps successful %s key changes after an explicit confirmation fails (remove=%s)",
    async (provider, remove, defaultProvider) => {
      const api = backend();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        braveConfigured: remove,
        openaiConfigured: remove,
        defaultProvider: "brave",
      });
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      const field = provider === "brave" ? "braveKey" : "openaiKey";
      api.searchSettings.mockRejectedValueOnce(new Error("keyring read failed"));
      controller.editSearchSetting(provider, remove ? "" : "saved-key");
      await controller.flushSettings();
      expect(api.searchSettings).toHaveBeenCalledOnce();
      expect(controller.state.error).toBe("");
      expect(controller.state.notice).toBe(remove ? "APIキーを削除しました。" : "");
      await controller.checkSearchSettings();
      expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith(provider, remove ? "" : "saved-key");
      expect(controller.state.drafts[field]).toBe("");
      expect(controller.state.settings).toMatchObject({
        ...openAiSettings,
        braveConfigured: provider === "brave" ? !remove : remove,
        openaiConfigured: provider === "openai" ? !remove : remove,
        defaultProvider,
        errors: { brave: "keyring read failed", openai: "keyring read failed" },
      });
      expect(controller.availableBulkProviders()).toEqual([]);
      expect(controller.state.error).toContain("keyring read failed");
      expect(controller.state.busy).toBe(false);
    },
  );

  it.each([
    ["brave", false, true],
    ["brave", true, true],
    ["openai", false, true],
    ["openai", true, true],
    ["brave", false, false],
    ["brave", true, false],
    ["openai", false, false],
    ["openai", true, false],
  ] as const)(
    "blocks a failed %s key mutation and permits retries (remove=%s, settings checked=%s)",
    async (provider, remove, checked) => {
      const api = backend();
      const settings = {
        ...openAiSettings,
        verifiedProviders: ["brave", "openai"] as SearchProvider[],
        braveConfigured: true,
        ...catalog,
        openaiConfigured: true,
        defaultProvider: "brave" as const,
      };
      if (checked) api.searchSettings.mockResolvedValueOnce(settings);
      else api.searchSettings.mockRejectedValueOnce(new Error("credential read failed"));
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      const before = controller.state.settings;
      const known = [...controller.state.checkedProviders];
      const field = provider === "brave" ? "braveKey" : "openaiKey";
      api.setApiKey.mockRejectedValueOnce(new Error("keyring write failed"));
      controller.editSearchSetting(provider, remove ? "" : "retry-key");
      await controller.flushSettings();
      expect(controller.state.drafts[field]).toBe(remove ? "" : "retry-key");
      expect(controller.state.settings).toEqual(
        before && {
          ...before,
          verifiedProviders: before.verifiedProviders.filter((entry) => entry !== provider),
        },
      );
      expect(controller.availableBulkProviders()).not.toContain(provider);
      expect(controller.state.checkedProviders).toEqual(known);
      expect(controller.state.notice).toBe("");
      expect(controller.state.settingErrors[provider]).toContain("設定を保存できませんでした");
      expect(api.searchSettings).toHaveBeenCalledOnce();
      controller.editSearchSetting(provider, remove ? "" : "retry-key");
      await controller.flushSettings();
      expect(api.setApiKey).toHaveBeenCalledTimes(2);
      expect(controller.state.error).toBe("");
      expect(controller.state.drafts[field]).toBe("");
      if (checked && provider === "openai" && !remove)
        expect(api.searchSettings.mock.calls).toEqual([[], [true]]);
      else expect(api.searchSettings).toHaveBeenCalledOnce();
    },
  );

  it("rechecks both providers when opening settings again after saving a key", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    const current = {
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      defaultProvider: "brave" as const,
    };
    api.searchSettings.mockResolvedValueOnce(current);
    controller.editSearchSetting("openai", "saved-key");
    await controller.flushSettings();
    expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).toHaveBeenCalledOnce();
    controller.closeSettings();
    await controller.navigate("settings");
    expect(controller.state.settings).toEqual(current);
    expect(controller.state.checkedProviders).toEqual(expect.arrayContaining(["brave", "openai"]));
    expect(controller.state.provider).toBe("brave");
    expect(controller.state.drafts.openaiKey).toBe("");
    expect(controller.state.error).toBe("");
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
  });
});

describe("comparison state and persistence boundaries", () => {
  it.each(["create-list", "rename-list", "rename-item"] as const)(
    "rejects whitespace-only names in %s and preserves the draft for correction",
    async (kind) => {
      const api = backend();
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      const modal =
        kind === "rename-item"
          ? { kind, itemId: 11 }
          : kind === "rename-list"
            ? { kind, listId: 1 }
            : { kind };
      await controller.openModal(modal);
      controller.state.drafts.name = " \t　 ";
      await controller.saveName();
      expect(controller.state.error).toBe("名前を入力してください。");
      expect(controller.state.modal).toEqual(modal);
      expect(controller.state.drafts.name).toBe(" \t　 ");
      expect(controller.state.busy).toBe(false);
      expect(api.createList).not.toHaveBeenCalled();
      expect(api.renameList).not.toHaveBeenCalled();
      expect(api.renameItem).not.toHaveBeenCalled();
      controller.state.drafts.name = " 修正した名前 ";
      await controller.saveName();
      expect(controller.state.error).toBe("");
      expect(controller.state.modal).toBeNull();
    },
  );

  it("updates the selected sidebar entry from the current list snapshot", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    const latest = {
      ...list(2),
      name: "別のウィンドウで変更したリスト",
      items: list(2).items.slice(0, 1),
      comparisonCount: 12,
      convergence: { ...list(2).convergence, converged: true },
    };
    api.getList.mockResolvedValue(latest);
    await controller.selectList(2);
    expect(controller.state.active).toEqual(latest);
    expect(controller.state.lists).toEqual([
      summary(list()),
      {
        id: 2,
        name: "別のウィンドウで変更したリスト",
        itemCount: 1,
        comparisonCount: 12,
        converged: true,
      },
    ]);
    expect(controller.state.view).toBe("ranking");
    await controller.selectList(2);
    expect(controller.state.lists).toHaveLength(2);
  });

  it("does not read bulk credentials when a sidebar selection enters items from ranking", async () => {
    const settled = {
      ...list(),
      convergence: { ...list().convergence, converged: true },
    };
    const api = backend(settled, list(2));
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.view).toBe("ranking");

    await controller.selectList(2);
    expect(controller.state.view).toBe("items");
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it("does not read bulk credentials when renaming a converged list enters items", async () => {
    const settled = {
      ...list(),
      convergence: { ...list().convergence, converged: true },
    };
    const api = backend(settled);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    api.renameList.mockResolvedValue({ ...settled, name: "改名後" });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.view).toBe("ranking");

    await controller.openModal({ kind: "rename-list", listId: 1 });
    controller.state.drafts.name = "改名後";
    await controller.saveName();
    expect(controller.state.view).toBe("items");
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it("does not read bulk credentials when deleting a converged list enters items", async () => {
    const settled = {
      ...list(),
      convergence: { ...list().convergence, converged: true },
    };
    const remaining = list(2);
    const api = backend(settled, remaining);
    api.listSummaries.mockResolvedValueOnce([summary(settled), summary(remaining)]);
    api.listSummaries.mockResolvedValue([summary(remaining)]);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.view).toBe("ranking");

    await controller.openModal({ kind: "delete-list", listId: 1 });
    await controller.confirmDelete();
    expect(controller.state.active).toEqual(remaining);
    expect(controller.state.view).toBe("items");
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it("does not read bulk credentials when comparison returns to items", async () => {
    const settled = {
      ...list(),
      convergence: { ...list().convergence, converged: true },
    };
    const api = backend(settled);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.view).toBe("ranking");

    api.resumeList.mockResolvedValue({ ...settled, items: settled.items.slice(0, 1) });
    api.nextPair.mockResolvedValue(null);
    await controller.startComparison();
    expect(controller.state.view).toBe("items");
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it("does not read bulk credentials when a deleted ranking list is replaced", async () => {
    const settled = {
      ...list(),
      convergence: { ...list().convergence, converged: true },
    };
    const remaining = list(2);
    const api = backend(settled, remaining);
    api.listSummaries.mockResolvedValueOnce([summary(settled), summary(remaining)]);
    api.listSummaries.mockResolvedValue([summary(remaining)]);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.view).toBe("ranking");

    api.resumeList.mockRejectedValueOnce("リストが見つかりません。");
    await controller.startComparison();
    expect(controller.state.active).toEqual(remaining);
    expect(controller.state.view).toBe("items");
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(api.searchSettings).not.toHaveBeenCalled();
  });

  it.each(["restart", "settled answer"] as const)(
    "recovers when a successful %s is followed by a sidebar refresh confirming list deletion",
    async (operation) => {
      const { controller, api, saved } = await comparison();
      const remaining = list(2);
      api.listSummaries.mockResolvedValue([summary(remaining)]);
      if (operation === "restart") await controller.startComparison();
      else {
        api.answer.mockResolvedValueOnce({
          ...saved,
          convergence: { ...saved.convergence, converged: true },
        });
        await controller.answer("equal");
      }
      expect(controller.state.active).toEqual(remaining);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.view).toBe("items");
      expect(controller.state.notice).toBe("");
      expect(controller.state.error).toBe("リストが見つかりません。");
      expect(controller.state.busy).toBe(false);
    },
  );

  it.each(["remaining", "empty"] as const)(
    "recovers a deleted active sidebar selection to the %s state",
    async (destination) => {
      const { controller, api } = await comparison();
      controller.state.drafts.items = "deleted draft";
      const remaining = list(2);
      api.getList.mockRejectedValueOnce("リストが見つかりません。");
      api.listSummaries.mockResolvedValue(destination === "remaining" ? [summary(remaining)] : []);
      await controller.selectList(1);
      expect(controller.state.active).toEqual(destination === "remaining" ? remaining : null);
      expect(controller.state.lists).toEqual(
        destination === "remaining" ? [summary(remaining)] : [],
      );
      expect(controller.state.pair).toBeNull();
      expect(controller.state.drafts.items).toBe("");
      expect(controller.state.view).toBe("items");
      expect(controller.state.error).toBe("リストが見つかりません。");
      expect(controller.state.busy).toBe(false);
    },
  );

  it.each([false, true])(
    "preserves the current list when another sidebar entry is missing (refresh failure=%s)",
    async (refreshFailure) => {
      const { controller, api, initial } = await comparison();
      const pair = controller.state.pair;
      controller.state.drafts.items = "current draft";
      api.getList.mockRejectedValueOnce(new Error("リストが見つかりません。"));
      if (refreshFailure) api.listSummaries.mockRejectedValueOnce("一覧を読み込めません。");
      else api.listSummaries.mockResolvedValue([summary(initial)]);
      await controller.selectList(2);
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.lists).toEqual([summary(initial)]);
      expect(controller.state.pair).toEqual(pair);
      expect(controller.state.drafts.items).toBe("current draft");
      expect(controller.state.view).toBe("compare");
      expect(controller.state.error).toBe(
        refreshFailure ? "一覧を読み込めません。" : "リストが見つかりません。",
      );
    },
  );

  it("clears a deleted active sidebar selection even when refreshing fails", async () => {
    const { controller, api } = await comparison();
    controller.state.drafts.items = "deleted draft";
    api.getList.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockRejectedValueOnce("一覧を読み込めません。");
    await controller.selectList(1);
    expect(controller.state.active).toBeNull();
    expect(controller.state.pair).toBeNull();
    expect(controller.state.lists.map((entry) => entry.id)).toEqual([2]);
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.error).toBe("一覧を読み込めません。");
  });

  it("reconciles both the requested and active sidebar entries if both were deleted", async () => {
    const { controller, api } = await comparison();
    const remaining = list(3);
    controller.state.drafts.items = "deleted draft";
    api.getList.mockRejectedValueOnce("リストが見つかりません。").mockResolvedValueOnce(remaining);
    api.listSummaries.mockResolvedValue([summary(remaining)]);
    await controller.selectList(2);
    expect(controller.state.active).toEqual(remaining);
    expect(controller.state.pair).toBeNull();
    expect(controller.state.lists).toEqual([summary(remaining)]);
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.view).toBe("items");
  });

  it("preserves sidebar state for a transient selection failure", async () => {
    const { controller, api, initial } = await comparison();
    const pair = controller.state.pair;
    const summaries = controller.state.lists;
    const summaryReads = api.listSummaries.mock.calls.length;
    controller.state.drafts.items = "current draft";
    api.getList.mockRejectedValueOnce("データベースを読み込めません。");
    await controller.selectList(2);
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.pair).toEqual(pair);
    expect(controller.state.lists).toEqual(summaries);
    expect(controller.state.drafts.items).toBe("current draft");
    expect(api.listSummaries).toHaveBeenCalledTimes(summaryReads);
    expect(controller.state.error).toBe("データベースを読み込めません。");
  });

  it("opens a remaining list when the initial list is deleted before loading", async () => {
    const first = list();
    const second = list(2);
    second.convergence.converged = true;
    const api = backend(first, second);
    api.listSummaries
      .mockResolvedValueOnce([summary(first), summary(second)])
      .mockResolvedValueOnce([summary(second)]);
    api.getList.mockRejectedValueOnce("リストが見つかりません。");
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    expect(controller.state.fatal).toBe(false);
    expect(controller.state.initialized).toBe(true);
    expect(controller.state.active).toEqual(second);
    expect(controller.state.lists).toEqual([summary(second)]);
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.error).toBe("");
  });

  describe.each(["startup", "after deletion"] as const)("list selection %s", (context) => {
    it("refreshes the first available list summary from the loaded snapshot", async () => {
      const { api, controller, load } = await listSelection(context);
      const stale = list(2);
      const current = {
        ...stale,
        name: "別のウィンドウで更新",
        items: stale.items.slice(0, 1),
        comparisonCount: 15,
        convergence: { ...stale.convergence, converged: true },
      };
      api.listSummaries.mockResolvedValue([summary(stale), summary(list(3))]);
      api.getList.mockResolvedValueOnce(current);
      if (context === "startup") controller.state.drafts.items = "startup draft";
      await load();
      expect(controller.state.active).toEqual(current);
      expect(controller.state.lists).toEqual([
        { id: 2, name: "別のウィンドウで更新", itemCount: 1, comparisonCount: 15, converged: true },
        summary(list(3)),
      ]);
      expect(controller.state.view).toBe(context === "startup" ? "ranking" : "items");
      expect(controller.state.drafts.items).toBe(context === "startup" ? "startup draft" : "");
      expect(controller.state.pair).toBeNull();
    });

    it("opens an empty interactive state when no lists remain", async () => {
      const { api, controller, load } = await listSelection(context);
      api.listSummaries.mockResolvedValueOnce([summary(list(2))]).mockResolvedValueOnce([]);
      api.getList.mockRejectedValueOnce("リストが見つかりません。");
      await load();
      expect(controller.state.fatal).toBe(false);
      expect(controller.state.initialized).toBe(true);
      expect(controller.state.active).toBeNull();
      expect(controller.state.lists).toEqual([]);
      expect(controller.state.error).toBe("");
      expect(controller.state.drafts.items).toBe("");
      await controller.openModal({ kind: "create-list" });
      expect(controller.state.modal).toEqual({ kind: "create-list" });
    });

    it("bounds repeated deletions and permits selecting a fresh list", async () => {
      const { api, controller, load } = await listSelection(context);
      const remaining = list(5);
      api.listSummaries
        .mockResolvedValueOnce([summary(list(2))])
        .mockResolvedValueOnce([summary(list(3))])
        .mockResolvedValueOnce([summary(list(4))])
        .mockResolvedValueOnce([summary(remaining)]);
      api.getList
        .mockRejectedValueOnce("リストが見つかりません。")
        .mockRejectedValueOnce("リストが見つかりません。")
        .mockRejectedValueOnce("リストが見つかりません。")
        .mockResolvedValueOnce(remaining);
      await load();
      expect(controller.state.fatal).toBe(false);
      expect(controller.state.initialized).toBe(true);
      expect(controller.state.busy).toBe(false);
      expect(controller.state.active).toBeNull();
      expect(controller.state.lists).toEqual([summary(remaining)]);
      expect(controller.state.notice).toContain("リストを選択");
      expect(controller.state.drafts.items).toBe("");
      await controller.selectList(remaining.id);
      expect(controller.state.active).toEqual(remaining);
    });

    it.each(["initial summaries", "lookup", "refreshed summaries"] as const)(
      "reports database errors in %s with the appropriate fatal state",
      async (failure) => {
        const { api, controller, load } = await listSelection(context);
        const error = "データベースを読み込めません。";
        if (failure === "initial summaries") api.listSummaries.mockRejectedValueOnce(error);
        else if (failure === "lookup") api.getList.mockRejectedValueOnce(error);
        else {
          api.getList.mockRejectedValueOnce("リストが見つかりません。");
          api.listSummaries.mockResolvedValueOnce([summary(list(2))]).mockRejectedValueOnce(error);
        }
        await load();
        expect(controller.state.fatal).toBe(context === "startup");
        expect(controller.state.initialized).toBe(context === "after deletion");
        expect(controller.state.error).toBe(error);
        expect(controller.state.active).toBeNull();
        expect(controller.state.drafts.items).toBe("");
      },
    );
  });

  it("trims bulk input, retains duplicate names, and submits only to the selected list", async () => {
    const first = list();
    const second = list(2);
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.state.drafts.items = "first list draft";
    await controller.selectList(second.id);
    expect(controller.state.drafts.items).toBe("");
    controller.state.drafts.items = "  A \r\n\n B \nA\n  ";
    api.addItems.mockResolvedValue({ ...second, revision: second.revision + 1 });
    await controller.addItems();
    expect(api.addItems).toHaveBeenCalledExactlyOnceWith(second.id, ["A", "B", "A"]);
    expect(controller.state.active?.id).toBe(second.id);
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.notice).toContain("3件");
    await controller.selectList(first.id);
    expect(controller.state.active).toEqual(first);
    controller.state.drafts.items = " \n\t";
    await controller.addItems();
    expect(controller.state.error).toBe("項目名を入力してください。");
    expect(controller.state.drafts.items).toBe(" \n\t");
    expect(api.addItems).toHaveBeenCalledTimes(1);
  });

  it("keeps entered names available when adding items cannot be saved", async () => {
    const { controller, api, initial } = await comparison();
    controller.state.drafts.items = "new one\nnew two";
    api.addItems.mockRejectedValue(new Error("保存できません"));
    await controller.addItems();
    expect(controller.state.drafts.items).toBe("new one\nnew two");
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.error).toBe("保存できません");
  });

  it.each(["remaining list", "new list"] as const)(
    "does not transfer item drafts from a deleted list to the %s",
    async (destination) => {
      const first = list();
      const second = list(2);
      const api = backend(first, second);
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      controller.state.drafts.items = "only for the deleted list";
      await controller.openModal({ kind: "delete-list", listId: 1 });
      api.listSummaries.mockResolvedValue(
        destination === "remaining list" ? [summary(second)] : [],
      );
      await controller.confirmDelete();
      if (destination === "new list") {
        api.createList.mockResolvedValue(second);
        api.listSummaries.mockResolvedValue([summary(second)]);
        await controller.openModal({ kind: "create-list" });
        controller.state.drafts.name = second.name;
        await controller.saveName();
      }
      expect(controller.state.active?.id).toBe(second.id);
      expect(controller.state.drafts.items).toBe("");
      await controller.addItems();
      expect(api.addItems).not.toHaveBeenCalled();
    },
  );

  it("removes a committed list deletion locally even if refreshing summaries fails", async () => {
    const first = list();
    const second = list(2);
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.state.drafts.items = "deleted list draft";
    await controller.openModal({ kind: "delete-list", listId: 1 });
    api.listSummaries.mockRejectedValueOnce(new Error("一覧の更新に失敗しました"));
    await controller.confirmDelete();
    expect(controller.state.lists).toEqual([summary(second)]);
    expect(controller.state.active).toBeNull();
    expect(controller.state.modal).toBeNull();
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.error).toBe("一覧の更新に失敗しました");
    await controller.selectList(second.id);
    expect(controller.state.active).toEqual(second);
  });

  it("loads a remaining list if the replacement disappears after deleting the active list", async () => {
    const first = list();
    const replacement = list(2);
    const remaining = list(3);
    remaining.convergence.converged = true;
    const api = backend(first, replacement);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.state.drafts.items = "deleted list draft";
    await controller.navigate("ranking");
    await controller.openModal({ kind: "delete-list", listId: 1 });
    api.listSummaries
      .mockResolvedValueOnce([summary(replacement), summary(remaining)])
      .mockResolvedValueOnce([summary(remaining)]);
    api.getList.mockRejectedValueOnce("リストが見つかりません。").mockResolvedValueOnce(remaining);
    await controller.confirmDelete();
    expect(controller.state.active).toEqual(remaining);
    expect(controller.state.lists).toEqual([summary(remaining)]);
    expect(controller.state.view).toBe("items");
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.modal).toBeNull();
    expect(controller.state.fatal).toBe(false);
    expect(controller.state.error).toBe("");
  });

  it("retains the active list, summaries, and draft when deletion itself fails", async () => {
    const { controller, api, initial } = await comparison();
    const summaries = controller.state.lists;
    controller.state.drafts.items = "keep this draft";
    await controller.openModal({ kind: "delete-list", listId: 1 });
    api.deleteList.mockRejectedValueOnce(new Error("削除できません"));
    await controller.confirmDelete();
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.lists).toEqual(summaries);
    expect(controller.state.pair).toEqual(proposal(initial));
    expect(controller.state.modal).toEqual({ kind: "delete-list", listId: 1 });
    expect(controller.state.drafts.items).toBe("keep this draft");
    expect(controller.state.error).toBe("削除できません");
  });

  it("does not transfer the previous list's item draft when creating a new list", async () => {
    const first = list();
    const second = list(2);
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    controller.state.drafts.items = "only for the previous list";
    await controller.openModal({ kind: "create-list" });
    controller.state.drafts.name = second.name;
    api.createList.mockResolvedValueOnce(second);
    await controller.saveName();
    expect(controller.state.active).toEqual(second);
    expect(controller.state.drafts.items).toBe("");
    await controller.addItems();
    expect(api.addItems).not.toHaveBeenCalled();
  });

  it("retains the previous list and its item draft when creating a new list fails", async () => {
    const { controller, api, initial } = await comparison();
    controller.state.drafts.items = "keep the previous list draft";
    await controller.openModal({ kind: "create-list" });
    controller.state.drafts.name = "new list";
    api.createList.mockRejectedValueOnce(new Error("作成できません"));
    await controller.saveName();
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.drafts.items).toBe("keep the previous list draft");
    expect(controller.state.modal).toEqual({ kind: "create-list" });
    expect(controller.state.error).toBe("作成できません");
  });

  it("replaces an existing sidebar summary after a committed edit despite refresh failure", async () => {
    const first = list();
    const second = list(2);
    const api = backend(first, second);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    for (const name of ["一度目の変更", "二度目の変更"]) {
      await controller.openModal({ kind: "rename-list", listId: 1 });
      controller.state.drafts.name = name;
      api.renameList.mockResolvedValueOnce({ ...first, name });
      api.listSummaries.mockRejectedValueOnce(new Error("一覧の更新に失敗しました"));
      await controller.saveName();
      expect(controller.state.lists).toEqual([
        { id: 1, name, itemCount: 2, comparisonCount: 0, converged: false },
        summary(second),
      ]);
    }
  });

  it("accepts only one answer while a save is pending", async () => {
    const { controller, api, initial, saved } = await comparison();
    let finish: ((value: ListState) => void) | undefined;
    api.answer.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.nextPair.mockResolvedValue(proposal(saved));
    const pending = controller.answer("a_strong");
    await controller.answer("b_strong");
    expect(api.answer).toHaveBeenCalledExactlyOnceWith(proposal(initial), "a_strong");
    expect(controller.state.busy).toBe(true);
    expect(controller.state.active).toEqual(initial);
    if (!finish) throw new Error("The save was not started");
    finish(saved);
    await pending;
    expect(controller.state.busy).toBe(false);
    expect(controller.state.active).toEqual(saved);
    expect(controller.state.pair?.revision).toBe(saved.revision);
  });

  it.each(["string", "Error"] as const)(
    "retains the current proposal and ratings after a transient save failure reported as %s",
    async (representation) => {
      const { controller, api, initial, saved } = await comparison();
      const message = "ディスクへの保存に失敗しました";
      api.answer.mockRejectedValueOnce(representation === "string" ? message : new Error(message));
      await controller.answer("equal");
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.pair).toEqual(proposal(initial));
      expect(api.nextPair).toHaveBeenCalledTimes(1);
      expect(controller.state.error).toBe(message);
      api.answer.mockResolvedValue(saved);
      api.nextPair.mockResolvedValue(proposal(saved));
      await controller.answer("equal");
      expect(api.answer).toHaveBeenCalledTimes(2);
      expect(controller.state.active).toEqual(saved);
      expect(controller.state.error).toBe("");
    },
  );

  it.each(["string", "Error"] as const)(
    "discards a revision-rejected proposal reported as %s and resumes with a fresh proposal",
    async (representation) => {
      const { controller, api, initial, saved } = await comparison();
      const message = "リストが更新されています。最新の比較を読み直してください。";
      api.answer.mockRejectedValueOnce(representation === "string" ? message : new Error(message));
      await controller.answer("equal");
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.error).toBe(
        "リストが更新されています。もう一度比較を開始してください。",
      );
      expect(controller.state.busy).toBe(false);
      await controller.answer("equal");
      expect(api.answer).toHaveBeenCalledOnce();

      api.resumeList.mockResolvedValue(saved);
      api.nextPair.mockResolvedValue(proposal(saved));
      await controller.startComparison();
      expect(controller.state.pair).toEqual(proposal(saved));
      expect(controller.state.error).toBe("");
      const updated = { ...saved, revision: saved.revision + 1, comparisonCount: 2 };
      api.answer.mockResolvedValue(updated);
      api.nextPair.mockResolvedValue(proposal(updated));
      await controller.answer("equal");
      expect(api.answer).toHaveBeenNthCalledWith(2, proposal(saved), "equal");
      expect(controller.state.active).toEqual(updated);
    },
  );

  it.each([
    ["string", "remaining"],
    ["Error", "remaining"],
    ["string", "empty"],
    ["Error", "empty"],
  ] as const)(
    "removes a deleted comparison list after a %s rejection and opens the %s state",
    async (representation, destination) => {
      const { controller, api } = await comparison();
      const remaining = list(2);
      remaining.convergence.converged = true;
      const message = "リストが見つかりません。";
      controller.state.drafts.items = "deleted list draft";
      api.answer.mockRejectedValueOnce(representation === "string" ? message : new Error(message));
      api.listSummaries.mockResolvedValue(destination === "remaining" ? [summary(remaining)] : []);
      api.getList.mockResolvedValue(remaining);
      await controller.answer("equal");
      expect(controller.state.pair).toBeNull();
      expect(controller.state.active).toEqual(destination === "remaining" ? remaining : null);
      expect(controller.state.lists).toEqual(
        destination === "remaining" ? [summary(remaining)] : [],
      );
      expect(controller.state.drafts.items).toBe("");
      expect(controller.state.view).toBe(destination === "remaining" ? "ranking" : "items");
      expect(controller.state.error).toBe(message);
      expect(controller.state.busy).toBe(false);
      await controller.answer("equal");
      expect(api.answer).toHaveBeenCalledOnce();
    },
  );

  it("keeps a deleted comparison list removed when refreshing the remaining lists fails", async () => {
    const { controller, api } = await comparison();
    controller.state.drafts.items = "deleted list draft";
    api.answer.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockRejectedValueOnce("一覧を読み込めません。");
    await controller.answer("equal");
    expect(controller.state.pair).toBeNull();
    expect(controller.state.active).toBeNull();
    expect(controller.state.lists.map((entry) => entry.id)).toEqual([2]);
    expect(controller.state.drafts.items).toBe("");
    expect(controller.state.view).toBe("items");
    expect(controller.state.error).toBe("一覧を読み込めません。");
    await controller.answer("equal");
    expect(api.answer).toHaveBeenCalledOnce();
    await controller.selectList(2);
    expect(controller.state.active?.id).toBe(2);
  });

  it.each(["resume", "pair selection"] as const)(
    "recovers when the current list disappears during %s after a rejected stale answer",
    async (failure) => {
      const { controller, api } = await comparison();
      api.answer.mockRejectedValueOnce(
        "リストが更新されています。最新の比較を読み直してください。",
      );
      await controller.answer("equal");
      const message = "リストが見つかりません。";
      if (failure === "resume") api.resumeList.mockRejectedValueOnce(message);
      else api.nextPair.mockRejectedValueOnce(message);
      api.listSummaries.mockResolvedValue([summary(list(2))]);
      await controller.startComparison();
      expect(controller.state.pair).toBeNull();
      expect(controller.state.active?.id).toBe(2);
      expect(controller.state.lists.map((entry) => entry.id)).toEqual([2]);
      expect(controller.state.view).toBe("items");
      expect(controller.state.error).toBe(message);
      await controller.answer("equal");
      expect(api.answer).toHaveBeenCalledOnce();
    },
  );

  it("recovers if a successfully answered list is deleted before automatic pair selection", async () => {
    const { controller, api, saved } = await comparison();
    api.answer.mockResolvedValueOnce(saved);
    api.nextPair.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    await controller.answer("equal");
    expect(controller.state.pair).toBeNull();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.lists.map((entry) => entry.id)).toEqual([2]);
    expect(controller.state.error).toBe("リストが見つかりません。");
    await controller.answer("equal");
    expect(api.answer).toHaveBeenCalledOnce();
  });

  it.each(["sidebar", "next pair"] as const)(
    "does not resubmit a committed answer when refreshing the %s fails",
    async (failure) => {
      const { controller, api, saved } = await comparison();
      api.answer.mockResolvedValue(saved);
      if (failure === "sidebar") api.listSummaries.mockRejectedValueOnce(new Error("更新失敗"));
      else api.nextPair.mockRejectedValueOnce(new Error("更新失敗"));
      await controller.answer("a_weak");
      expect(controller.state.active).toEqual(saved);
      if (failure === "sidebar") {
        expect(controller.state.lists[0]).toEqual({
          id: 1,
          name: "リスト1",
          itemCount: 2,
          comparisonCount: 1,
          converged: false,
        });
      }
      expect(controller.state.pair).toBeNull();
      expect(controller.state.error).toBe("更新失敗");
      await controller.answer("a_weak");
      expect(api.answer).toHaveBeenCalledTimes(1);
      api.nextPair.mockResolvedValue(proposal(saved));
      api.resumeList.mockResolvedValue(saved);
      await controller.startComparison();
      expect(controller.state.pair?.revision).toBe(saved.revision);
    },
  );

  it.each(["newer revision", "older revision", "missing pair"] as const)(
    "requires explicit restart when automatic pair selection returns a %s after saving",
    async (interference) => {
      const { controller, api, saved } = await comparison();
      const latest = { ...saved, revision: saved.revision + 2 };
      api.answer.mockResolvedValue(saved);
      let next: PairProposal | null = null;
      if (interference === "newer revision") next = proposal(latest);
      else if (interference === "older revision")
        next = proposal({ ...saved, revision: saved.revision - 1 });
      api.nextPair.mockResolvedValue(next);
      await controller.answer("equal");
      expect(controller.state.active).toEqual(saved);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.error).toBe(
        "リストが更新されています。もう一度比較を開始してください。",
      );
      expect(controller.state.busy).toBe(false);
      await controller.answer("equal");
      expect(api.answer).toHaveBeenCalledOnce();

      api.resumeList.mockResolvedValue(latest);
      api.nextPair.mockResolvedValue(proposal(latest));
      await controller.startComparison();
      expect(controller.state.active).toEqual(latest);
      expect(controller.state.pair).toEqual(proposal(latest));
      expect(controller.state.error).toBe("");
    },
  );

  it("shows the ranking at convergence and uses the reset returned by resume before comparing again", async () => {
    const { controller, api, saved } = await comparison();
    const settled: ListState = {
      ...saved,
      convergence: {
        converged: true,
        maxSigma: 2.4,
        maxRankSpan: 1,
        observedAnswers: 20,
        requiredAnswers: 20,
      },
    };
    api.answer.mockResolvedValue(settled);
    await controller.answer("a_weak");
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.notice).toContain("順位ほぼ確定");
    expect(controller.state.pair).toBeNull();
    expect(api.nextPair).toHaveBeenCalledTimes(1);
    const resumed = {
      ...settled,
      revision: settled.revision + 1,
      convergence: { ...settled.convergence, converged: false, observedAnswers: 0 },
    };
    api.resumeList.mockResolvedValue(resumed);
    api.resumeList.mockClear();
    api.nextPair.mockResolvedValue(proposal(resumed));
    await controller.startComparison();
    expect(api.resumeList).toHaveBeenCalledExactlyOnceWith(settled.id);
    expect(controller.state.active).toEqual(resumed);
    expect(controller.state.pair?.revision).toBe(resumed.revision);
    expect(controller.state.view).toBe("compare");
  });

  it.each([false, true])(
    "starts comparison from current backend state when cached convergence is %s",
    async (cachedConverged) => {
      const cached = list();
      cached.convergence.converged = cachedConverged;
      const current: ListState = {
        ...cached,
        revision: 9,
        comparisonCount: 27,
        convergence: {
          ...cached.convergence,
          converged: false,
          observedAnswers: cachedConverged ? 7 : 0,
        },
      };
      const api = backend(cached);
      api.resumeList.mockResolvedValue(current);
      api.nextPair.mockResolvedValue(proposal(current));
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.startComparison();
      expect(controller.state.active).toEqual(current);
      expect(controller.state.pair).toEqual(proposal(current));
      expect(controller.state.view).toBe("compare");
    },
  );

  it("retries comparison start when a proposal belongs to a newer revision", async () => {
    const cached = list();
    const current = { ...cached, revision: 6 };
    const api = backend(cached);
    api.resumeList.mockResolvedValueOnce(cached).mockResolvedValueOnce(current);
    api.nextPair.mockResolvedValue(proposal(current));
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    api.listSummaries.mockClear();
    await controller.startComparison();
    expect(controller.state.active).toEqual(current);
    expect(controller.state.pair).toEqual(proposal(current));
    expect(api.listSummaries).toHaveBeenCalledOnce();
    expect(controller.state.error).toBe("");
  });

  it.each(["string", "Error"] as const)(
    "retries a native stale-revision rejection reported as %s during comparison start",
    async (representation) => {
      const cached = list();
      const current = { ...cached, revision: cached.revision + 1 };
      const api = backend(cached);
      const message = "リストが更新されています。最新の比較を読み直してください。";
      api.resumeList.mockResolvedValueOnce(cached).mockResolvedValue(current);
      api.nextPair
        .mockRejectedValueOnce(representation === "string" ? message : new Error(message))
        .mockResolvedValue(proposal(current));
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.startComparison();
      expect(api.resumeList).toHaveBeenCalledTimes(2);
      expect(api.nextPair).toHaveBeenCalledTimes(2);
      expect(controller.state.active).toEqual(current);
      expect(controller.state.pair).toEqual(proposal(current));
      expect(controller.state.error).toBe("");
    },
  );

  it("starts comparison if another instance added items to a cached empty list", async () => {
    const current = list();
    const cached = { ...current, items: [], revision: 1 };
    const api = backend(current);
    api.getList.mockResolvedValueOnce(cached);
    api.resumeList.mockResolvedValue(current);
    api.nextPair.mockResolvedValue(proposal(current));
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.startComparison();
    expect(controller.state.active).toEqual(current);
    expect(controller.state.pair).toEqual(proposal(current));
    expect(controller.state.view).toBe("compare");
  });

  it.each(["newer revision", "missing pair", "stale rejection"] as const)(
    "bounds comparison start retries for a %s and leaves no actionable stale pair",
    async (interference) => {
      const { controller, api, initial, saved } = await comparison();
      api.resumeList.mockClear();
      api.nextPair.mockClear();
      api.listSummaries.mockClear();
      if (interference === "stale rejection")
        api.nextPair.mockRejectedValue(
          "リストが更新されています。最新の比較を読み直してください。",
        );
      else
        api.nextPair.mockResolvedValue(interference === "newer revision" ? proposal(saved) : null);
      await controller.startComparison();
      expect(api.resumeList).toHaveBeenCalledTimes(3);
      expect(api.nextPair).toHaveBeenCalledTimes(3);
      expect(api.listSummaries).not.toHaveBeenCalled();
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.busy).toBe(false);
      expect(controller.state.error).toBe(
        "リストが更新されています。もう一度比較を開始してください。",
      );
      await controller.answer("equal");
      expect(api.answer).not.toHaveBeenCalled();

      api.resumeList.mockResolvedValue(saved);
      api.nextPair.mockResolvedValue(proposal(saved));
      await controller.startComparison();
      expect(controller.state.active).toEqual(saved);
      expect(controller.state.pair).toEqual(proposal(saved));
      expect(controller.state.error).toBe("");
    },
  );

  it.each(["before resume", "after resume"] as const)(
    "returns to item management when another instance removes an item %s",
    async (timing) => {
      const { controller, api, initial } = await comparison();
      const current = { ...initial, revision: 8, items: initial.items.slice(0, 1) };
      if (timing === "after resume") api.resumeList.mockResolvedValueOnce(initial);
      api.resumeList.mockResolvedValue(current);
      api.nextPair.mockResolvedValue(null);
      await controller.startComparison();
      expect(controller.state.active).toEqual(current);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.view).toBe("items");
      expect(controller.state.error).toBe("");
      expect(controller.state.busy).toBe(false);
    },
  );

  it.each(["resume", "next pair", "sidebar"] as const)(
    "keeps the latest returned list but discards the previous pair when %s fails during start",
    async (failure) => {
      const { controller, api, initial, saved } = await comparison();
      api.resumeList.mockResolvedValue(saved);
      api.nextPair.mockResolvedValue(proposal(saved));
      const error = new Error("比較の準備に失敗しました");
      if (failure === "resume") api.resumeList.mockRejectedValueOnce(error);
      else if (failure === "next pair") api.nextPair.mockRejectedValueOnce(error);
      else api.listSummaries.mockRejectedValueOnce(error);
      await controller.startComparison();
      expect(controller.state.active).toEqual(failure === "resume" ? initial : saved);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.busy).toBe(false);
      expect(controller.state.error).toBe("比較の準備に失敗しました");
      await controller.answer("equal");
      expect(api.answer).not.toHaveBeenCalled();
    },
  );

  it("does not discard the current list if selecting a different list fails", async () => {
    const { controller, api, initial } = await comparison();
    api.getList.mockRejectedValueOnce(new Error("読み込み失敗"));
    await controller.selectList(2);
    expect(controller.state.active).toEqual(initial);
    expect(controller.state.pair).toEqual(proposal(initial));
    expect(controller.state.error).toBe("読み込み失敗");
  });

  it.each([
    ["success", "read"],
    ["failure", "read"],
    ["success", "write"],
    ["failure", "write"],
  ] as const)(
    "ignores a dismissed modal settings %s while a newer %s remains pending",
    async (outcome, operation) => {
      const initial = list();
      const api = backend(initial);
      const controller = new AppController(api, vi.fn());
      let finishOld: (() => void) | undefined;
      api.searchSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishOld = () => {
              if (outcome === "success")
                resolve({
                  ...openAiSettings,
                  braveConfigured: false,
                  defaultProvider: "brave",
                });
              else reject(new Error("古い設定の読み込みに失敗しました"));
            };
          }),
      );
      await controller.initialize();
      await controller.openModal({ kind: "image", itemId: 11 });
      const oldOpen = controller.checkSearchSettings();
      controller.closeModal();
      const currentSettings = {
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        defaultProvider: "openai" as const,
      };
      let finishCurrent: (() => void) | undefined;
      let pending: Promise<void>;
      if (operation === "read") {
        api.searchSettings.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishCurrent = () => resolve(currentSettings);
            }),
        );
        await controller.openModal({ kind: "image", itemId: 12 });
        pending = controller.checkSearchSettings();
      } else {
        await controller.openModal({ kind: "create-list" });
        controller.state.drafts.name = "new list";
        api.createList.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishCurrent = () => resolve(initial);
            }),
        );
        pending = controller.saveName();
      }
      if (!finishOld) throw new Error("The first read must have started");
      finishOld();
      await oldOpen;
      if (operation === "read") {
        await vi.waitFor(() => expect(api.searchSettings).toHaveBeenCalledTimes(2));
        expect(controller.state.modal).toEqual({ kind: "image", itemId: 12 });
      }
      expect(controller.state.settings).toBeNull();
      expect(controller.state.provider).toBe("brave");
      expect(controller.state.busy).toBe(true);
      expect(controller.state.error).toBe("");
      if (operation === "write") {
        controller.closeModal();
        expect(controller.state.modal).toEqual({ kind: "create-list" });
      }
      if (!finishCurrent) throw new Error("The current operation must have started");
      finishCurrent();
      await pending;
      expect(controller.state.busy).toBe(false);
      if (operation === "read") {
        expect(controller.state.settings).toEqual(currentSettings);
        expect(controller.state.provider).toBe("openai");
      }
    },
  );

  it.each([
    ["result", "before"],
    ["error", "before"],
    ["result", "after"],
    ["error", "after"],
  ] as const)(
    "ignores a dismissed image search's %s arriving %s the reopened modal's search completes",
    async (outcome, order) => {
      const initial = list();
      const api = backend(initial);
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["brave"] as SearchProvider[],
        braveConfigured: true,
        defaultProvider: "brave",
      });
      const controller = new AppController(api, vi.fn());
      const oldCandidate: ImageCandidate = {
        id: "old",
        title: "Old image",
        previewUrl: "data:image/png;base64,AA==",
        sourceUrl: "https://example.org/old",
      };
      const newCandidate = { ...oldCandidate, id: "new", title: "New image" };
      let finishOld: (() => void) | undefined;
      let finishNew: (() => void) | undefined;
      api.searchImages
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishOld = () => {
                if (outcome === "result") resolve([oldCandidate]);
                else reject(new Error("古い検索のエラー"));
              };
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishNew = () => resolve([newCandidate]);
            }),
        );
      await controller.initialize();
      await controller.openModal({ kind: "image", itemId: 11 });
      await controller.checkSearchSettings();
      const oldSearch = controller.searchImages();
      controller.closeModal();
      await controller.openModal({ kind: "image", itemId: 12 });
      const newSearch = controller.searchImages();
      if (!finishOld || !finishNew) throw new Error("Both searches must have started");
      if (order === "before") {
        finishOld();
        await oldSearch;
        expect(controller.state.busy).toBe(true);
        expect(controller.state.candidates).toEqual([]);
        expect(controller.state.searched).toBe(false);
      }
      finishNew();
      await newSearch;
      if (order === "after") {
        finishOld();
        await oldSearch;
      }
      expect(controller.state.modal).toEqual({ kind: "image", itemId: 12 });
      expect(controller.state.busy).toBe(false);
      expect(controller.state.searched).toBe(true);
      expect(controller.state.candidates).toEqual([newCandidate]);
      expect(controller.state.error).toBe("");
    },
  );
});

async function answeredComparison() {
  const context = await comparison();
  const { api, initial, saved, controller } = context;
  const restored = { ...initial, revision: saved.revision + 1 };
  api.answer.mockResolvedValue(saved);
  api.nextPair.mockResolvedValue({ ...proposal(saved), a: saved.items[0]!, b: saved.items[1]! });
  api.resumeList.mockResolvedValue(saved);
  api.getList.mockResolvedValue(saved);
  api.undoAnswer.mockResolvedValue(restored);
  await controller.answer("a_weak");
  return { ...context, restored };
}

describe("undoing the last comparison answer", () => {
  it("does nothing without a committed answer or after a failed first answer", async () => {
    const { api, controller } = await comparison();
    expect(controller.state.canUndoAnswer).toBe(false);
    await controller.undoAnswer();
    api.answer.mockRejectedValueOnce("保存できません。");
    await controller.answer("equal");
    await controller.undoAnswer();
    expect(api.undoAnswer).not.toHaveBeenCalled();
    expect(controller.state.canUndoAnswer).toBe(false);
  });

  it("restores the last snapshot once, preserves A/B order, and reanswers using the new revision", async () => {
    const { api, controller, initial, saved, restored } = await answeredComparison();
    expect(controller.state.pair?.a.id).not.toBe(proposal(initial).a.id);
    expect(controller.state.canUndoAnswer).toBe(true);
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(initial.id, saved.revision);
    expect(controller.state.active).toEqual(restored);
    expect(controller.state.lists.find((entry) => entry.id === initial.id)).toEqual(
      summary(restored),
    );
    expect(controller.state.pair).toEqual(proposal(restored));
    expect(controller.state.view).toBe("compare");
    expect(controller.state.canUndoAnswer).toBe(false);
    expect(controller.state.notice).toContain("同じペアにもう一度回答");
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
    const revisedAnswer = { ...saved, revision: restored.revision + 1 };
    api.answer.mockResolvedValue(revisedAnswer);
    api.nextPair.mockResolvedValue(proposal(revisedAnswer));
    await controller.answer("b_strong");
    expect(api.answer).toHaveBeenNthCalledWith(2, proposal(restored), "b_strong");
    expect(controller.state.active).toEqual(revisedAnswer);
    expect(controller.state.canUndoAnswer).toBe(true);
  });

  it("replaces the undo receipt on the next answer and never exposes an older answer", async () => {
    const { api, controller, saved } = await answeredComparison();
    const second = { ...saved, revision: saved.revision + 1, comparisonCount: 2 };
    api.answer.mockResolvedValue(second);
    api.nextPair.mockResolvedValue(proposal(second));
    await controller.answer("equal");
    const restored = { ...saved, revision: second.revision + 1 };
    api.undoAnswer.mockResolvedValue(restored);
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(second.id, second.revision);
    expect(controller.state.active?.comparisonCount).toBe(1);
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
    expect(controller.state.active).toEqual(restored);
  });

  it.each(["string", "Error"] as const)(
    "keeps the snapshot and receipt retryable after a transient undo failure reported as %s",
    async (representation) => {
      const { api, controller, saved, restored } = await answeredComparison();
      const pair = controller.state.pair;
      const message = "取り消しを保存できません。";
      api.undoAnswer.mockRejectedValueOnce(
        representation === "string" ? message : new Error(message),
      );
      await controller.undoAnswer();
      expect(controller.state.active).toEqual(saved);
      expect(controller.state.pair).toEqual(pair);
      expect(controller.state.canUndoAnswer).toBe(true);
      expect(controller.state.error).toBe(message);
      await controller.undoAnswer();
      expect(api.undoAnswer).toHaveBeenCalledTimes(2);
      expect(controller.state.active).toEqual(restored);
      expect(controller.state.canUndoAnswer).toBe(false);
      expect(controller.state.error).toBe("");
    },
  );

  it("serializes repeated undo clicks, answers, skips and navigation while undo is pending", async () => {
    const { api, controller, saved, restored } = await answeredComparison();
    let finish!: (value: ListState) => void;
    api.undoAnswer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = controller.undoAnswer();
    await controller.undoAnswer();
    await controller.answer("equal");
    await controller.skipComparison();
    await controller.navigate("items");
    await controller.openModal({ kind: "rename-list", listId: 1 });
    expect(api.undoAnswer).toHaveBeenCalledExactlyOnceWith(saved.id, saved.revision);
    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(api.nextPair).toHaveBeenCalledTimes(2);
    expect(controller.state.active).toEqual(saved);
    expect(controller.state.view).toBe("compare");
    expect(controller.state.modal).toBeNull();
    expect(controller.state.busy).toBe(true);
    finish(restored);
    await pending;
    expect(controller.state.busy).toBe(false);
    expect(controller.state.active).toEqual(restored);
  });

  it("does not undo while another answer is pending or while a modal is open", async () => {
    const { api, controller, saved } = await answeredComparison();
    await controller.openModal({ kind: "rename-list", listId: 1 });
    await controller.undoAnswer();
    expect(api.undoAnswer).not.toHaveBeenCalled();
    controller.closeModal();
    let finish!: (value: ListState) => void;
    api.answer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = controller.answer("equal");
    await controller.undoAnswer();
    expect(api.undoAnswer).not.toHaveBeenCalled();
    expect(controller.state.active).toEqual(saved);
    const second = { ...saved, revision: saved.revision + 1, comparisonCount: 2 };
    api.nextPair.mockResolvedValue(proposal(second));
    finish(second);
    await pending;
    expect(controller.state.canUndoAnswer).toBe(true);
  });

  it.each(["sidebar", "next pair"] as const)(
    "can undo an already committed answer even if fetching the %s failed",
    async (failure) => {
      const { api, controller, initial, saved } = await comparison();
      const restored = { ...initial, revision: saved.revision + 1 };
      api.answer.mockResolvedValue(saved);
      api.undoAnswer.mockResolvedValue(restored);
      if (failure === "sidebar") api.listSummaries.mockRejectedValueOnce("更新に失敗。");
      else api.nextPair.mockRejectedValueOnce("更新に失敗。");
      await controller.answer("a_weak");
      expect(controller.state.pair).toBeNull();
      expect(controller.state.canUndoAnswer).toBe(true);
      await controller.undoAnswer();
      expect(controller.state.active).toEqual(restored);
      expect(controller.state.pair).toEqual(proposal(restored));
      expect(controller.state.error).toBe("");
    },
  );

  it("keeps a committed undo and same pair usable when refreshing its sidebar fails", async () => {
    const { api, controller, restored } = await answeredComparison();
    api.listSummaries.mockRejectedValueOnce("一覧を更新できません。");
    await controller.undoAnswer();
    expect(controller.state.active).toEqual(restored);
    expect(controller.state.pair).toEqual(proposal(restored));
    expect(controller.state.canUndoAnswer).toBe(false);
    expect(controller.state.error).toBe("一覧を更新できません。");
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
  });

  it("retains undo through same-list pages and selection while the revision is unchanged", async () => {
    const { api, controller, saved, restored } = await answeredComparison();
    for (const view of ["ranking", "tier", "items", "settings"] as const) {
      await controller.navigate(view);
      expect(controller.state.canUndoAnswer).toBe(true);
    }
    await controller.selectList(saved.id);
    expect(controller.state.canUndoAnswer).toBe(true);
    await controller.navigate("compare");
    expect(controller.state.canUndoAnswer).toBe(true);
    await controller.undoAnswer();
    expect(controller.state.pair).toEqual(proposal(restored));
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
  });

  it("undoes the converging final answer after page navigation without resetting its ranking window", async () => {
    const { api, controller, initial, saved } = await comparison();
    const settled = { ...saved, convergence: { ...saved.convergence, converged: true } };
    const restored = { ...initial, revision: settled.revision + 1 };
    api.answer.mockResolvedValue(settled);
    api.undoAnswer.mockResolvedValue(restored);
    await controller.answer("a_strong");
    expect(controller.state.view).toBe("ranking");
    expect(controller.state.canUndoAnswer).toBe(true);
    api.resumeList.mockClear();
    await controller.navigate("tier");
    await controller.navigate("compare");
    expect(api.resumeList).not.toHaveBeenCalled();
    expect(controller.state.active).toEqual(settled);
    expect(controller.state.canUndoAnswer).toBe(true);
    await controller.undoAnswer();
    expect(controller.state.active).toEqual(restored);
    expect(controller.state.active?.convergence.converged).toBe(false);
    expect(controller.state.pair).toEqual(proposal(restored));
  });

  it("invalidates undo when deliberately continuing a converged comparison resets its window", async () => {
    const { api, controller, saved } = await comparison();
    const settled = { ...saved, convergence: { ...saved.convergence, converged: true } };
    api.answer.mockResolvedValue(settled);
    await controller.answer("equal");
    const resumed = {
      ...settled,
      revision: settled.revision + 1,
      comparisonWindow: [100, 100] as [number, number],
      convergence: { ...settled.convergence, converged: false, observedAnswers: 0 },
    };
    api.resumeList.mockResolvedValue(resumed);
    api.nextPair.mockResolvedValue(proposal(resumed));
    await controller.startComparison();
    expect(controller.state.active).toEqual(resumed);
    expect(controller.state.canUndoAnswer).toBe(false);
    await controller.undoAnswer();
    expect(api.undoAnswer).not.toHaveBeenCalled();
  });

  it.each(["rename", "add", "delete", "tag", "image", "reset"] as const)(
    "invalidates undo after a committed %s operation changes revision",
    async (operation) => {
      const { api, controller, saved } = await answeredComparison();
      const changed = { ...saved, revision: saved.revision + 1 };
      if (operation === "rename") {
        api.renameList.mockResolvedValue(changed);
        await controller.openModal({ kind: "rename-list", listId: 1 });
        controller.state.drafts.name = "変更後";
        await controller.saveName();
      } else if (operation === "add") {
        api.addItems.mockResolvedValue(changed);
        controller.state.drafts.items = "追加項目";
        await controller.addItems();
      } else if (operation === "delete") {
        api.deleteItem.mockResolvedValue({ ...changed, items: changed.items.slice(1) });
        await controller.openModal({ kind: "delete-item", itemId: saved.items[0]!.id });
        await controller.confirmDelete();
      } else if (operation === "tag") {
        api.createTag.mockResolvedValue(changed);
        await controller.openModal({ kind: "tags" });
        controller.state.tagDraft = "新しいタグ";
        await controller.saveTag();
      } else if (operation === "image") {
        api.setLocalImage.mockResolvedValue(changed);
        await controller.openModal({ kind: "image", itemId: saved.items[0]!.id });
        await controller.changeImage("local");
      } else {
        api.resetComparisons.mockResolvedValue(changed);
        await controller.openModal({ kind: "reset-comparisons", listId: 1 });
        await controller.resetComparisons();
      }
      expect(controller.state.active?.revision).toBe(changed.revision);
      expect(controller.state.canUndoAnswer).toBe(false);
      controller.closeModal();
      await controller.undoAnswer();
      expect(api.undoAnswer).not.toHaveBeenCalled();
    },
  );

  it("does not transfer undo to another list or restore it after returning", async () => {
    const { api, controller, saved } = await answeredComparison();
    api.getList.mockImplementation(async (id) => (id === saved.id ? saved : list(2)));
    await controller.selectList(2);
    expect(controller.state.canUndoAnswer).toBe(false);
    await controller.selectList(saved.id);
    await controller.undoAnswer();
    expect(api.undoAnswer).not.toHaveBeenCalled();
  });

  it.each(["string", "Error"] as const)(
    "reloads an externally changed item and clears stale undo on a %s revision conflict",
    async (representation) => {
      const { api, controller, saved } = await answeredComparison();
      const changed = { ...saved, revision: saved.revision + 1, items: saved.items.slice(1) };
      const message = "リストが更新されています。最新の比較を読み直してください。";
      api.undoAnswer.mockRejectedValueOnce(
        representation === "string" ? message : new Error(message),
      );
      api.getList.mockResolvedValue(changed);
      await controller.undoAnswer();
      expect(controller.state.active).toEqual(changed);
      expect(controller.state.pair).toBeNull();
      expect(controller.state.canUndoAnswer).toBe(false);
      expect(controller.state.error).toContain("リストが更新されています。");
      await controller.undoAnswer();
      expect(api.undoAnswer).toHaveBeenCalledTimes(1);
    },
  );

  it("clears stale undo even if refreshing after a revision conflict fails", async () => {
    const { api, controller, saved } = await answeredComparison();
    api.undoAnswer.mockRejectedValueOnce(
      "リストが更新されています。最新の比較を読み直してください。",
    );
    api.getList.mockRejectedValueOnce("読み直しに失敗。");
    await controller.undoAnswer();
    expect(controller.state.active).toEqual(saved);
    expect(controller.state.pair).toBeNull();
    expect(controller.state.canUndoAnswer).toBe(false);
    expect(controller.state.error).toBe("読み直しに失敗。");
    await controller.undoAnswer();
    expect(api.undoAnswer).toHaveBeenCalledTimes(1);
  });

  it("recovers a deleted list without retaining its undo receipt", async () => {
    const { api, controller } = await answeredComparison();
    api.undoAnswer.mockRejectedValueOnce("リストが見つかりません。");
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    api.getList.mockResolvedValue(list(2));
    await controller.undoAnswer();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.pair).toBeNull();
    expect(controller.state.canUndoAnswer).toBe(false);
    expect(controller.state.error).toBe("リストが見つかりません。");
  });

  it("restores skipped-pair cooldowns from before the answer, including holds that had expired", async () => {
    const { api, controller } = await skippingComparison();
    await controller.skipComparison();
    await controller.answer("equal");
    const answeredPair = controller.state.pair;
    await controller.answer("a_weak");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
    await controller.undoAnswer();
    expect(controller.state.pair?.a.id).toBe(answeredPair?.a.id);
    expect(controller.state.pair?.b.id).toBe(answeredPair?.b.id);
    await controller.skipComparison();
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([
      [11, 12],
      [11, 13],
    ]);
  });

  it("removes skips made after the answer and restores its pre-answer holds from an all-held state", async () => {
    const { api, controller } = await skippingComparison();
    await controller.skipComparison();
    const answeredPair = controller.state.pair;
    await controller.answer("equal");
    await controller.skipComparison();
    await controller.skipComparison();
    expect(controller.state.comparisonPaused).toBe(true);
    expect(controller.state.canUndoAnswer).toBe(true);
    await controller.undoAnswer();
    expect(controller.state.comparisonPaused).toBe(false);
    expect(controller.state.pair?.a.id).toBe(answeredPair?.a.id);
    expect(controller.state.pair?.b.id).toBe(answeredPair?.b.id);
    await controller.answer("b_weak");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([[11, 12]]);
    await controller.answer("equal");
    expect(api.nextPair.mock.lastCall?.[1]).toEqual([]);
  });
});

describe("OpenAI image search settings", () => {
  it.each(["api", "chatgpt"] as const)(
    "saves only listed choices and restores %s models and selection on restart",
    async (mode) => {
      const api = backend();
      const settings = {
        ...openAiSettings,
        braveConfigured: false,
        defaultProvider: "openai" as const,
        openaiConfigured: true,
        openaiAuthMode: mode,
        openaiModels: [] as string[],
        openaiCatalogId: null as string | null,
        chatgptConnected: mode === "chatgpt",
        chatgptSharing: mode === "chatgpt",
        chatgptActiveProfile: mode === "chatgpt" ? "account-a" : null,
      };
      api.searchSettings.mockImplementation(async () => ({ ...settings }));
      api.saveOpenAiSettings.mockImplementation(async (model) => {
        settings.openaiModel = model ?? "";
        return [settings.openaiModel, mode];
      });
      api.openAiModels.mockImplementation(async () => {
        settings.openaiModels = ["first", "second"];
        settings.openaiCatalogId = "fetched";
        return settings.openaiModels;
      });
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      controller.editSearchSetting("model", "second");
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      await controller.refreshOpenAiModels();
      expect(api.openAiModels).toHaveBeenCalledExactlyOnceWith(
        mode,
        settings.chatgptActiveProfile,
        null,
      );
      expect(controller.state.drafts.openaiModel).toBe("");
      controller.editSearchSetting("model", "unlisted");
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      controller.editSearchSetting("model", "second");
      await controller.flushSettings();
      expect(api.saveOpenAiSettings).toHaveBeenCalledExactlyOnceWith("second", mode, "fetched");
      const restarted = new AppController(api, vi.fn());
      await restarted.navigate("settings");
      expect(restarted.state.drafts.openaiModel).toBe("second");
      expect(restarted.state.openaiModels).toEqual(["first", "second"]);
      expect(restarted.state.openaiAuthMode).toBe(mode);
      expect(api.openAiModels).toHaveBeenCalledOnce();
    },
  );

  const connected = {
    ...openAiSettings,
    ...catalog,
    openaiConfigured: true,
    braveConfigured: true,
    defaultProvider: "brave" as const,
    verifiedProviders: ["brave", "openai"] as SearchProvider[],
  };

  it("keeps the same catalog on a failed refresh and clears a removed selection on success", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValueOnce(connected).mockResolvedValueOnce({
      ...connected,
      openaiModels: ["different"],
      openaiModel: "",
      openaiCatalogId: "updated",
      braveConfigured: false,
      verifiedProviders: [],
    });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    api.openAiModels
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(["different"]);
    await controller.refreshOpenAiModels();
    expect(controller.state.error).toContain("offline");
    expect(controller.state.openaiModels).toEqual(catalog.openaiModels);
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    await controller.refreshOpenAiModels();
    expect(controller.state.openaiModels).toEqual(["different"]);
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    expect(api.searchSettings).toHaveBeenLastCalledWith(true);
    await controller.testSearchConnection("openai");
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });

  it("restores another key's models even if all candidates in the first catalog were excluded", async () => {
    const api = backend();
    api.searchSettings
      .mockResolvedValueOnce({
        ...connected,
        openaiModels: [],
        openaiModel: "",
        verifiedProviders: ["brave"],
      })
      .mockResolvedValueOnce(connected);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    expect(controller.state.drafts.openaiModel).toBe("");
    controller.editSearchSetting("openai", "another-key");
    await controller.flushSettings();
    expect(controller.state.openaiModels).toEqual(catalog.openaiModels);
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(api.openAiModels).not.toHaveBeenCalled();
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("restores only the matching API key's models when switching keys and clears them on removal", async () => {
    const api = backend();
    api.searchSettings
      .mockResolvedValueOnce(connected)
      .mockResolvedValueOnce({
        ...connected,
        openaiModels: [],
        openaiModel: "",
        openaiCatalogId: null,
      })
      .mockResolvedValueOnce(connected);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    controller.editSearchSetting("openai", "replacement-key");
    controller.editSearchSetting("model", "replacement-model");
    await controller.flushSettings();
    expect(controller.state.openaiModels).toEqual([]);
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
    controller.editSearchSetting("openai", "original-key");
    await controller.flushSettings();
    expect(api.searchSettings.mock.calls).toEqual([[], [true], [true]]);
    expect(controller.state.openaiModels).toEqual(catalog.openaiModels);
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    controller.editSearchSetting("openai", "");
    await controller.flushSettings();
    expect(controller.state.openaiModels).toEqual([]);
    expect(controller.state.drafts.openaiModel).toBe("");
    await controller.refreshOpenAiModels();
    expect(api.openAiModels).not.toHaveBeenCalled();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("does not reuse the old catalog or undo a saved API key when the new catalog read fails", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValueOnce(connected).mockRejectedValueOnce(new Error("offline"));
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    controller.editSearchSetting("openai", "replacement-key");
    await controller.flushSettings();
    expect(api.searchSettings).toHaveBeenLastCalledWith(true);
    expect(controller.state.drafts.openaiKey).toBe("");
    expect(controller.state.settings?.openaiConfigured).toBe(true);
    expect(controller.state.openaiModels).toEqual([]);
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("restores the separate selections when toggling API and ChatGPT and never falls back on a fetch failure", async () => {
    const api = backend();
    const plan = {
      ...connected,
      openaiAuthMode: "chatgpt" as const,
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptActiveProfile: "profile-a",
      openaiCatalogId: "plan-id",
      openaiModel: "plan-model",
      openaiModels: ["plan-model"],
    };
    api.searchSettings
      .mockResolvedValueOnce(connected)
      .mockResolvedValueOnce(plan)
      .mockResolvedValueOnce(connected);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    const changing = controller.changeOpenAiAuthMode("chatgpt");
    expect(controller.state.openaiModels).toEqual([]);
    expect(controller.state.drafts.openaiModel).toBe("");
    await changing;
    api.openAiModels.mockRejectedValueOnce(new Error("offline"));
    await controller.refreshOpenAiModels();
    expect(api.openAiModels).toHaveBeenCalledExactlyOnceWith("chatgpt", "profile-a", "plan-id");
    expect(controller.state.drafts.openaiModel).toBe("plan-model");
    expect(controller.state.openaiModels).toEqual(["plan-model"]);
    await controller.changeOpenAiAuthMode("api");
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(controller.state.openaiModels).toEqual(catalog.openaiModels);
    expect(api.saveOpenAiSettings.mock.calls).toEqual([
      [null, "chatgpt", null],
      [null, "api", null],
    ]);
    expect(api.openAiModels).toHaveBeenCalledOnce();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("keeps a failed model change ineligible for search, then permits correction", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValueOnce(connected);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    api.saveOpenAiSettings.mockRejectedValueOnce(new Error("settings write failed"));
    controller.editSearchSetting("model", "replacement-model");
    await controller.flushSettings();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    expect(controller.state.settingErrors.model).toContain("設定を保存できませんでした");
    expect(controller.state.drafts.openaiModel).toBe("");
    controller.editSearchSetting("model", "saved-model");
    await controller.flushSettings();
    expect(controller.state.settingErrors.model).toBeUndefined();
    expect(controller.state.settings?.openaiModel).toBe("saved-model");
    expect(api.saveOpenAiSettings).toHaveBeenCalledTimes(2);
  });

  it("requires an explicit choice for manual and bulk search with a retired default", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValue({
      ...connected,
      defaultProvider: "ollama" as SearchProvider,
      verifiedProviders: ["brave"],
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    expect(controller.state.provider).toBeNull();
    await controller.searchImages();
    expect(api.searchImages).not.toHaveBeenCalled();
    controller.closeModal();
    controller.openBulkImages();
    await controller.checkSearchSettings();
    expect(controller.state.bulkProvider).toBeNull();
    await controller.runBulkImages();
    expect(api.autoRegisterImage).not.toHaveBeenCalled();
    expect(api.testSearchConnection).not.toHaveBeenCalled();
  });

  it("ignores a model list response after leaving settings, including while another write is busy", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.navigate("settings");
    api.searchSettings.mockResolvedValueOnce({
      ...connected,
      openaiModels: [],
      openaiModel: "",
      openaiCatalogId: null,
    });
    await controller.checkSearchSettings();
    let finishModels = (_models: string[]) => {};
    api.openAiModels.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishModels = resolve;
        }),
    );
    const reading = controller.refreshOpenAiModels();
    await controller.navigate("items");
    await controller.openModal({ kind: "rename-list", listId: 1 });
    controller.state.drafts.name = "renamed";
    let finishWrite = (_list: ListState) => {};
    api.renameList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = resolve;
        }),
    );
    const writing = controller.saveName();
    finishModels(["late-model"]);
    await reading;
    expect(controller.state.openaiModels).toEqual([]);
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.state.busy).toBe(true);
    finishWrite(list());
    await writing;
  });

  it.each([
    "モデルID archived-model は提供終了の可能性があります。モデルを変更してください。",
    "モデルID archived-model にアクセスできません。アクセス権を確認してください。",
    "モデルID archived-model は見つからないか利用できません。モデルIDを確認してください。",
    "モデルID archived-model で画像検索ツールを利用できません。モデルを変更してください。",
    "モデルID archived-model の認証に失敗しました。APIキーを確認してください。",
    "モデルID archived-model の利用制限に達しました。時間を置いて再試行してください。",
    "モデルID archived-model の検索に接続できません。通信状態を確認してください。",
  ])(
    "retains selected model, provider, images and candidates after an OpenAI failure: %s",
    async (message) => {
      const initial = list();
      initial.items[0]!.image = { path: "existing.png", sourceUrl: "https://example.org/source" };
      const api = backend(initial);
      const settings = {
        ...openAiSettings,
        verifiedProviders: ["brave", "openai"] as SearchProvider[],
        braveConfigured: true,
        ...catalog,
        openaiConfigured: true,
        openaiModels: ["archived-model"],
        openaiModel: "archived-model",
        defaultProvider: "openai" as const,
      };
      api.searchSettings.mockResolvedValue(settings);
      const candidate: ImageCandidate = {
        id: "previous",
        title: "Previous image",
        previewUrl: "data:image/png;base64,AA==",
        sourceUrl: "https://example.org/previous",
      };
      api.searchImages.mockResolvedValueOnce([candidate]).mockRejectedValueOnce(new Error(message));
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.openModal({ kind: "image", itemId: 11 });
      await controller.checkSearchSettings();
      await controller.searchImages();
      await controller.searchImages();
      expect(controller.state.candidates).toEqual([candidate]);
      expect(controller.state.searched).toBe(true);
      expect(controller.state.active).toEqual(initial);
      expect(controller.state.settings).toEqual(settings);
      expect(controller.state.provider).toBe("openai");
      expect(controller.state.error).toBe(message);
      expect(api.searchImages.mock.calls).toEqual([
        ["openai", "項目1"],
        ["openai", "項目1"],
      ]);
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      expect(api.setRemoteImage).not.toHaveBeenCalled();
    },
  );

  it("preserves OpenAI settings and provider on a subsequent credential read failure", async () => {
    const api = backend();
    const settings = {
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      openaiModel: "saved-model",
      defaultProvider: "openai" as const,
    };
    api.searchSettings
      .mockResolvedValueOnce(settings)
      .mockRejectedValueOnce(new Error("keyring denied"));
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    await controller.checkSearchSettings();
    expect(controller.state.provider).toBe("openai");
    expect(controller.state.settings).toMatchObject(settings);
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.state.openaiModels).toEqual([]);
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });

  it.each(["api", "chatgpt"] as const)(
    "uses OpenAI for manual and bulk search with %s authentication",
    async (authMode) => {
      const api = backend();
      api.searchSettings.mockResolvedValue({
        ...openAiSettings,
        verifiedProviders: ["openai"] as SearchProvider[],
        braveConfigured: false,
        ...catalog,
        openaiConfigured: true,
        openaiAuthMode: authMode,
        chatgptConnected: authMode === "chatgpt",
        chatgptSharing: authMode === "chatgpt",
        defaultProvider: "openai",
      });
      const controller = new AppController(api, vi.fn());
      await controller.initialize();
      await controller.openModal({ kind: "image", itemId: 11 });
      await controller.checkSearchSettings();
      await controller.searchImages();
      expect(api.searchImages).toHaveBeenCalledExactlyOnceWith("openai", "項目1");
      controller.closeModal();
      controller.openBulkImages();
      expect(controller.state.bulkProvider).toBe("openai");
      await controller.runBulkImages();
      expect(api.autoRegisterImage.mock.calls).toEqual([
        [1, 11, "openai"],
        [1, 12, "openai"],
      ]);
    },
  );
});

describe("ChatGPT status transitions", () => {
  it("keeps the selected provider without carrying a model across ChatGPT accounts", async () => {
    const api = backend();
    const saved = {
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      openaiAuthMode: "chatgpt" as const,
      openaiModel: "saved-model",
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptAccount: "first@example.org",
      defaultProvider: "openai" as const,
    };
    api.searchSettings.mockResolvedValueOnce(saved).mockResolvedValue({
      ...saved,
      chatgptAccount: "second@example.org",
      openaiModel: "",
      openaiModels: [],
      openaiCatalogId: null,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    controller.state.openaiModels = ["old-account-model"];
    await controller.connectChatGpt(true);
    expect(controller.state.provider).toBe("openai");
    expect(controller.state.settings?.openaiModel).toBe("");
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.state.settings?.chatgptAccount).toBe("second@example.org");
    expect(controller.state.openaiModels).toEqual([]);
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });

  it.each(["success", "failure", "partial failure"] as const)(
    "clears local readiness while preserving an uncertain revocation error when status refresh is a %s",
    async (refresh) => {
      const api = backend();
      const saved = {
        ...openAiSettings,
        verifiedProviders: ["brave", "openai"] as SearchProvider[],
        braveConfigured: true,
        ...catalog,
        openaiConfigured: true,
        openaiAuthMode: "chatgpt" as const,
        chatgptConnected: true,
        chatgptSharing: true,
        chatgptAccount: "person@example.org",
        defaultProvider: "openai" as const,
      };
      api.searchSettings.mockResolvedValueOnce(saved);
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      controller.state.openaiModels = ["previous-model"];
      api.disconnectChatGpt.mockRejectedValueOnce(
        new Error("端末の接続は解除しましたが、リモートでの失効を確認できませんでした。"),
      );
      const disconnected = {
        ...saved,
        openaiConfigured: false,
        chatgptConnected: false,
        chatgptSharing: false,
        chatgptAccount: null,
        defaultProvider: "brave" as const,
      };
      if (refresh === "failure")
        api.searchSettings.mockRejectedValueOnce(new Error("keyring denied"));
      else
        api.searchSettings.mockResolvedValueOnce(
          refresh === "success"
            ? disconnected
            : { ...disconnected, errors: { openai: "status unavailable" } },
        );
      await controller.disconnectChatGpt();
      expect(controller.state.settings?.chatgptConnected).toBe(false);
      expect(controller.state.settings?.chatgptSharing).toBe(false);
      expect(controller.state.settings?.chatgptAccount).toBeNull();
      expect(controller.state.settings?.openaiConfigured).toBe(false);
      expect(controller.state.provider).toBe("openai");
      expect(controller.availableBulkProviders()).not.toContain("openai");
      expect(controller.state.error).toContain("リモートでの失効を確認できませんでした");
      expect(controller.state.openaiModels).toEqual([]);
      expect(api.searchSettings).toHaveBeenCalledTimes(2);
    },
  );

  it("requires saving a changed authentication mode before refreshing model suggestions", async () => {
    const api = backend();
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      braveConfigured: false,
      defaultProvider: "brave",
      openaiAuthMode: "chatgpt",
      openaiConfigured: true,
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptActiveProfile: "target",
    });
    controller.state.openaiModels = ["api-model"];
    controller.state.openaiAuthMode = "chatgpt";
    await controller.refreshOpenAiModels();
    expect(api.openAiModels).not.toHaveBeenCalled();
    await controller.changeOpenAiAuthMode("chatgpt");
    expect(controller.state.openaiModels).toEqual([]);
    await controller.refreshOpenAiModels();
    expect(api.openAiModels).toHaveBeenCalledExactlyOnceWith("chatgpt", "target", null);
  });
});

describe("independent OpenAI credential settings", () => {
  it("does not acknowledge ChatGPT readiness or clear its error when saving an API key before a mode change", async () => {
    const api = backend();
    const settings = {
      ...openAiSettings,
      braveConfigured: false,
      openaiAuthMode: "chatgpt" as const,
      defaultProvider: "openai" as const,
      errors: { openai: "ChatGPTの接続を確認してください。" },
    };
    api.searchSettings.mockResolvedValue(settings);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    controller.state.openaiAuthMode = "api";
    controller.editSearchSetting("openai", "new-api-key");
    await controller.flushSettings();
    expect(api.setApiKey).toHaveBeenCalledExactlyOnceWith("openai", "new-api-key");
    expect(controller.state.settings?.openaiAuthMode).toBe("chatgpt");
    expect(controller.state.settings?.errors?.openai).toBe("ChatGPTの接続を確認してください。");
    expect(controller.availableBulkProviders()).not.toContain("openai");
    expect(controller.state.checkedProviders).not.toContain("openai");
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });
});

describe("initial saved OpenAI preferences", () => {
  it("does not offer a legacy manual model on a first partial credential read failure", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      braveConfigured: false,
      openaiModel: "persisted-unlisted-model",
      openaiAuthMode: "chatgpt",
      defaultProvider: "brave",
      errors: { openai: "ChatGPT credentials unavailable" },
    });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.state.openaiAuthMode).toBe("chatgpt");
    expect(controller.state.settings?.openaiModel).toBe("persisted-unlisted-model");
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });
});

describe("ChatGPT connection status confirmation", () => {
  function connectedSettings() {
    return {
      ...openAiSettings,
      verifiedProviders: ["brave", "openai"] as SearchProvider[],
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      openaiAuthMode: "chatgpt" as const,
      openaiModel: "saved-model",
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptAccount: "first@example.org",
      defaultProvider: "openai" as const,
    };
  }

  it("accepts a newly persisted account after native connect returns a previous-record cleanup warning", async () => {
    const api = backend();
    const saved = connectedSettings();
    api.searchSettings.mockResolvedValueOnce(saved).mockResolvedValueOnce({
      ...saved,
      chatgptAccount: "second@example.org",
      openaiModel: "",
      openaiModels: [],
      openaiCatalogId: null,
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    controller.state.openaiModels = ["previous-account-model"];
    api.connectChatGpt.mockRejectedValueOnce(
      new Error("新しい接続は保存しましたが、以前の資格情報を削除できませんでした。"),
    );
    await controller.connectChatGpt(true);
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
    expect(controller.state.settings?.chatgptAccount).toBe("second@example.org");
    expect(controller.state.settings?.chatgptConnected).toBe(true);
    expect(controller.state.settings?.chatgptSharing).toBe(true);
    expect(controller.state.settings?.openaiModel).toBe("");
    expect(controller.state.drafts.openaiModel).toBe("");
    expect(controller.state.provider).toBe("openai");
    expect(controller.availableBulkProviders()).not.toContain("openai");
    expect(controller.state.error).toBe(
      "新しい接続は保存しましたが、以前の資格情報を削除できませんでした。",
    );
    expect(controller.state.openaiModels).toEqual([]);
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
  });

  it("preserves a confirmed existing account when connection fails before authentication", async () => {
    const api = backend();
    const saved = connectedSettings();
    api.searchSettings.mockResolvedValue(saved);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    api.connectChatGpt.mockRejectedValueOnce(new Error("認証の開始前に接続できませんでした。"));
    await controller.connectChatGpt(true);
    expect(controller.state.settings).toEqual(saved);
    expect(controller.state.provider).toBe("openai");
    expect(controller.availableBulkProviders()).toContain("openai");
    expect(controller.state.error).toBe("認証の開始前に接続できませんでした。");
    expect(api.searchSettings).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "error"] as const)(
    "preserves prior account state but marks readiness unconfirmed after connect %s and failed status refresh",
    async (outcome) => {
      const api = backend();
      const saved = connectedSettings();
      api.searchSettings
        .mockResolvedValueOnce(saved)
        .mockRejectedValueOnce(new Error("status read failed"));
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      if (outcome === "error")
        api.connectChatGpt.mockRejectedValueOnce(new Error("previous-record cleanup failed"));
      await controller.connectChatGpt(true);
      expect(controller.state.settings).toMatchObject({
        ...saved,
        verifiedProviders: ["brave"],
      });
      expect(controller.state.settings?.errors?.openai).toBe("status read failed");
      expect(controller.state.provider).toBe("openai");
      expect(controller.state.drafts.openaiModel).toBe("");
      expect(controller.state.checkedProviders).not.toContain("openai");
      expect(controller.availableBulkProviders()).not.toContain("openai");
      expect(controller.state.error).toContain(
        "接続状態を再確認できませんでした: status read failed",
      );
      if (outcome === "error")
        expect(controller.state.error).toContain("previous-record cleanup failed");
      expect(api.searchSettings).toHaveBeenCalledTimes(2);
    },
  );

  it("combines a connection warning with a partial OpenAI status-read error while preserving the prior summary", async () => {
    const api = backend();
    const saved = connectedSettings();
    api.searchSettings.mockResolvedValueOnce(saved).mockResolvedValueOnce({
      ...saved,
      chatgptConnected: false,
      chatgptSharing: false,
      chatgptAccount: null,
      openaiConfigured: false,
      errors: { openai: "status unavailable" },
    });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    api.connectChatGpt.mockRejectedValueOnce(new Error("previous-record cleanup failed"));
    await controller.connectChatGpt(true);
    expect(controller.state.settings).toMatchObject(saved);
    expect(controller.state.settings?.errors?.openai).toBe("status unavailable");
    expect(controller.availableBulkProviders()).not.toContain("openai");
    expect(controller.state.provider).toBe("openai");
    expect(controller.state.error).toContain("previous-record cleanup failed");
    expect(controller.state.error).toContain(
      "接続状態を再確認できませんでした: status unavailable",
    );
  });
});

describe("saved ChatGPT profiles", () => {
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
      openaiAuthMode: "chatgpt" as const,
      openaiModel: "saved-model",
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptAccount: "same@example.org",
      chatgptProfiles: profiles,
      chatgptActiveProfile: "issued-client-a",
      defaultProvider: "openai" as const,
    };
  }

  it("restores the target profile catalog and retains search results and unrelated drafts", async () => {
    const api = backend();
    const saved = profileSettings();
    api.searchSettings
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce({
        ...saved,
        chatgptActiveProfile: "issued-client-b",
        openaiCatalogId: "profile-b",
        openaiModel: "profile-b-model",
        openaiModels: ["profile-b-model"],
        defaultProvider: "brave",
      });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    const candidate: ImageCandidate = {
      id: "previous",
      title: "Previous",
      previewUrl: "data:image/png;base64,AA==",
      sourceUrl: "https://example.org/image",
    };
    controller.state.candidates = [candidate];
    controller.state.searched = true;
    await controller.navigate("settings");
    controller.state.drafts.openaiKey = "unsaved-key";
    controller.state.openaiModels = ["previous-account-model"];
    await controller.selectChatGptProfile("issued-client-b");
    expect(api.selectChatGptProfile).toHaveBeenCalledExactlyOnceWith("issued-client-b");
    expect(controller.state.settings?.chatgptProfiles).toEqual(profiles);
    expect(controller.state.settings?.chatgptActiveProfile).toBe("issued-client-b");
    expect(controller.state.settings?.openaiModel).toBe("profile-b-model");
    expect(controller.state.settings?.openaiAuthMode).toBe("chatgpt");
    expect(controller.state.provider).toBe("openai");
    expect(controller.state.drafts.openaiModel).toBe("profile-b-model");
    expect(controller.state.openaiAuthMode).toBe("chatgpt");
    expect(controller.state.drafts.openaiKey).toBe("unsaved-key");
    expect(controller.state.candidates).toEqual([candidate]);
    expect(controller.state.searched).toBe(true);
    expect(controller.state.openaiModels).toEqual(["profile-b-model"]);
    expect(api.connectChatGpt).not.toHaveBeenCalled();
    expect(api.openAiModels).not.toHaveBeenCalled();
    expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
    expect(api.setApiKey).not.toHaveBeenCalled();
    controller.resumeImageSearch();
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 11 });
    expect(controller.state.candidates).toEqual([candidate]);
  });

  it("retains all profiles when adding another account and can switch back locally", async () => {
    const api = backend();
    const saved = profileSettings();
    const added = {
      id: "issued-client-c",
      account: "third@example.org",
      connected: true,
      sharing: true,
    };
    const updated = {
      ...saved,
      chatgptProfiles: [...profiles, added],
      chatgptActiveProfile: added.id,
      chatgptAccount: added.account,
    };
    api.searchSettings
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(updated)
      .mockResolvedValueOnce({
        ...updated,
        chatgptActiveProfile: profiles[0]!.id,
        chatgptAccount: profiles[0]!.account,
      });
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    await controller.connectChatGpt(true);
    expect(controller.state.settings?.chatgptProfiles).toEqual([...profiles, added]);
    await controller.selectChatGptProfile("issued-client-a");
    expect(controller.state.settings?.chatgptActiveProfile).toBe("issued-client-a");
    expect(controller.state.settings?.chatgptProfiles).toHaveLength(3);
    expect(api.connectChatGpt).toHaveBeenCalledExactlyOnceWith(true);
    expect(api.selectChatGptProfile).toHaveBeenCalledExactlyOnceWith("issued-client-a");
  });

  it.each(["success", "failure"] as const)(
    "disconnects only the active profile, preserving selection and peers when status refresh is %s",
    async (refresh) => {
      const api = backend();
      const saved = profileSettings();
      const disconnectedProfiles = profiles.map((profile) =>
        profile.id === "issued-client-a"
          ? { ...profile, connected: false, sharing: false }
          : profile,
      );
      const disconnected = {
        ...saved,
        openaiConfigured: false,
        chatgptConnected: false,
        chatgptSharing: false,
        chatgptAccount: null,
        chatgptProfiles: disconnectedProfiles,
        defaultProvider: "brave" as const,
      };
      api.searchSettings.mockResolvedValueOnce(saved);
      if (refresh === "success") api.searchSettings.mockResolvedValueOnce(disconnected);
      else api.searchSettings.mockRejectedValueOnce(new Error("status refresh unavailable"));
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      await controller.disconnectChatGpt();
      expect(controller.state.settings?.chatgptProfiles).toEqual(disconnectedProfiles);
      expect(controller.state.settings?.chatgptActiveProfile).toBe("issued-client-a");
      expect(controller.state.provider).toBe("openai");
      expect(controller.availableBulkProviders()).not.toContain("openai");
      expect(controller.availableBulkProviders()).toEqual(["brave"]);
      expect(api.selectChatGptProfile).not.toHaveBeenCalled();
    },
  );

  it.each(["failure", "partial failure"] as const)(
    "retains the registry and previous selection when a profile status refresh is a %s",
    async (refresh) => {
      const api = backend();
      const saved = profileSettings();
      api.searchSettings.mockResolvedValueOnce(saved);
      if (refresh === "failure")
        api.searchSettings.mockRejectedValueOnce(new Error("registry read failed"));
      else
        api.searchSettings.mockResolvedValueOnce({
          ...saved,
          chatgptProfiles: [],
          chatgptActiveProfile: null,
          chatgptConnected: false,
          chatgptSharing: false,
          chatgptAccount: null,
          openaiConfigured: false,
          errors: { openai: "registry read failed" },
        });
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      await controller.selectChatGptProfile("issued-client-b");
      expect(controller.state.settings?.chatgptProfiles).toEqual(profiles);
      expect(controller.state.settings?.chatgptActiveProfile).toBe("issued-client-a");
      expect(controller.state.settings?.chatgptAccount).toBe("same@example.org");
      expect(controller.state.settings?.openaiModel).toBe("saved-model");
      expect(controller.state.provider).toBe("openai");
      expect(controller.state.error).toContain("registry read failed");
      expect(controller.availableBulkProviders()).not.toContain("openai");
      expect(controller.availableBulkProviders()).toEqual(["brave"]);
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
      expect(api.connectChatGpt).not.toHaveBeenCalled();
    },
  );

  it("preserves a confirmed prior selection if activation fails and ignores unknown or already active entries", async () => {
    const api = backend();
    const saved = profileSettings();
    api.searchSettings.mockResolvedValue(saved);
    const controller = new AppController(api, vi.fn());
    await controller.navigate("settings");
    await controller.selectChatGptProfile("issued-client-a");
    await controller.selectChatGptProfile("missing-profile");
    expect(api.selectChatGptProfile).not.toHaveBeenCalled();
    api.selectChatGptProfile.mockRejectedValueOnce(new Error("profile selection write failed"));
    await controller.selectChatGptProfile("issued-client-b");
    expect(controller.state.settings).toEqual(saved);
    expect(controller.state.error).toBe("profile selection write failed");
    expect(controller.availableBulkProviders()).toContain("openai");
  });
});

describe("OpenAI settings read recovery", () => {
  const settings = {
    ...openAiSettings,
    verifiedProviders: ["openai"] as SearchProvider[],
    braveConfigured: false,
    ...catalog,
    openaiConfigured: true,
    openaiModels: ["persisted-model"],
    openaiModel: "persisted-model",
    defaultProvider: "openai" as const,
  };

  it("selects healthy OpenAI on the first settings read when Brave fails", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValue({
      ...settings,
      errors: { brave: "Brave keyring denied" },
    });
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    expect(controller.availableBulkProviders()).toEqual(["openai"]);
    expect(controller.state.settings?.defaultProvider).toBe("openai");
    expect(controller.state.provider).toBe("openai");
    await controller.searchImages();
    expect(api.searchImages).toHaveBeenCalledExactlyOnceWith("openai", "項目1");
  });

  it.each(["before initial read", "after initial read"] as const)(
    "ignores unlisted draft values made %s when checking credentials",
    async (timing) => {
      const api = backend();
      api.searchSettings.mockResolvedValue(settings);
      const controller = new AppController(api, vi.fn());
      if (timing === "after initial read") {
        await controller.navigate("settings");
        controller.closeSettings();
      }
      controller.state.drafts.openaiModel = "unsaved-manual-model";
      controller.state.openaiAuthMode = "chatgpt";
      await controller.navigate("settings");
      expect(controller.state.drafts.openaiModel).toBe("persisted-model");
      expect(controller.state.openaiAuthMode).toBe("api");
      expect(controller.state.settings?.openaiModel).toBe("persisted-model");
      expect(controller.state.settings?.openaiAuthMode).toBe("api");
      expect(api.saveOpenAiSettings).not.toHaveBeenCalled();
    },
  );

  it.each(["success", "error"] as const)(
    "waits for a cancelled model-list worker's %s before a new settings read uses the native slot",
    async (outcome) => {
      const api = backend();
      let nativeBusy = false;
      let finishModels = () => {};
      api.openAiModels.mockImplementationOnce(() => {
        nativeBusy = true;
        return new Promise((resolve, reject) => {
          finishModels = () => {
            nativeBusy = false;
            if (outcome === "success") resolve(["abandoned-model"]);
            else reject(new Error("abandoned model request failed"));
          };
        });
      });
      api.searchSettings.mockImplementation(async () => {
        if (nativeBusy) throw new Error("native settings slot already in use");
        return settings;
      });
      const controller = new AppController(api, vi.fn());
      await controller.navigate("settings");
      api.searchSettings.mockClear();
      const modelsRead = controller.refreshOpenAiModels();
      await controller.navigate("items");
      const settingsRead = controller.navigate("settings");
      await Promise.resolve();
      const callsWhileNativeBusy = api.searchSettings.mock.calls.length;
      finishModels();
      await Promise.all([modelsRead, settingsRead]);
      expect(callsWhileNativeBusy).toBe(0);
      expect(api.searchSettings).toHaveBeenCalledOnce();
      expect(controller.state.settings).toEqual(settings);
      expect(controller.state.openaiModels).toEqual(["persisted-model"]);
      expect(controller.state.error).toBe("");
      expect(controller.state.busy).toBe(false);
    },
  );

  it("keeps the image-search return target when navigating to settings again on the same page", async () => {
    const api = backend();
    api.searchSettings.mockResolvedValue(settings);
    const candidate: ImageCandidate = {
      id: "kept",
      title: "Previous result",
      previewUrl: "data:image/png;base64,AA==",
      sourceUrl: "https://example.org/image",
    };
    api.searchImages.mockResolvedValue([candidate]);
    const controller = new AppController(api, vi.fn());
    await controller.initialize();
    await controller.openModal({ kind: "image", itemId: 11 });
    await controller.checkSearchSettings();
    await controller.searchImages();
    await controller.navigate("settings");
    const target = controller.state.imageSearchReturn;
    await controller.navigate("settings");
    expect(controller.state.imageSearchReturn).toEqual(target);
    controller.resumeImageSearch();
    expect(controller.state.modal).toEqual({ kind: "image", itemId: 11 });
    expect(controller.state.candidates).toEqual([candidate]);
    expect(controller.state.searched).toBe(true);
    expect(controller.state.drafts.query).toBe("項目1");
  });
});

describe("bulk image registration lifecycle", () => {
  async function setupBulk(initial = list()) {
    const api = backend(initial);
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      verifiedProviders: ["brave"] as SearchProvider[],
      braveConfigured: true,
      defaultProvider: "brave",
    });
    const changed = vi.fn();
    const controller = new AppController(api, changed);
    await controller.initialize();
    controller.openBulkImages();
    await controller.checkSearchSettings();
    api.getList.mockClear();
    return { api, controller, changed };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  }

  it("runs sequentially with the original item order and provider, publishing each count", async () => {
    const { api, controller, changed } = await setupBulk();
    const first = deferred<"registered">();
    const second = deferred<"unavailable">();
    api.autoRegisterImage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const running = controller.runBulkImages();
    expect(api.autoRegisterImage.mock.calls).toEqual([[1, 11, "brave"]]);
    expect(controller.state.bulkRun).toMatchObject({ done: 0, total: 2, running: true });
    controller.state.bulkProvider = "openai";
    controller.state.active!.items.reverse();
    changed.mockClear();
    first.resolve("registered");
    await vi.waitFor(() => expect(api.autoRegisterImage).toHaveBeenCalledTimes(2));
    expect(api.autoRegisterImage.mock.calls).toEqual([
      [1, 11, "brave"],
      [1, 12, "brave"],
    ]);
    expect(controller.state.bulkRun).toMatchObject({ done: 1, registered: 1, skipped: 0 });
    expect(changed).toHaveBeenCalledOnce();
    expect(api.getList).not.toHaveBeenCalled();
    second.resolve("unavailable");
    await running;
    expect(controller.state.bulkRun).toMatchObject({ done: 2, registered: 1, skipped: 1 });
    expect(api.getList).toHaveBeenCalledExactlyOnceWith(1);
    expect(controller.state.notice).toBe(
      "画像の一括登録が完了しました。2 / 2 件を処理し、1 件を登録、1 件を見送りました。",
    );
  });

  it("preserves partial counts and both registration and reload errors", async () => {
    const { api, controller } = await setupBulk();
    api.autoRegisterImage
      .mockResolvedValueOnce("registered")
      .mockRejectedValueOnce(new Error("registration failed"));
    api.getList.mockRejectedValueOnce(new Error("reload failed"));
    await controller.runBulkImages();
    expect(controller.state.bulkRun).toMatchObject({
      total: 2,
      done: 1,
      registered: 1,
      skipped: 0,
      running: false,
      stopped: false,
    });
    expect(controller.state.error).toBe(
      "registration failed リストを再取得できませんでした: reload failed",
    );
    expect(controller.state.notice).toContain("中断しました。1 / 2 件を処理");
    expect(controller.state.busy).toBe(false);
  });

  it("does not count an unknown response and reloads without starting the next item", async () => {
    const { api, controller } = await setupBulk();
    // Native responses are checked at runtime even though the API type is narrower.
    api.autoRegisterImage.mockResolvedValueOnce("unknown" as "registered");
    await controller.runBulkImages();
    expect(api.autoRegisterImage).toHaveBeenCalledOnce();
    expect(controller.state.bulkRun).toMatchObject({ done: 0, registered: 0, skipped: 0 });
    expect(controller.state.error).toBe("画像登録の結果を確認できませんでした。");
    expect(api.getList).toHaveBeenCalledExactlyOnceWith(1);
    expect(controller.state.busy).toBe(false);
  });

  it("treats repeated stop during the final item as completion", async () => {
    const initial = list();
    initial.items[1]!.image = { path: "existing.png", sourceUrl: null };
    const { api, controller, changed } = await setupBulk(initial);
    const result = deferred<"registered">();
    api.autoRegisterImage.mockReturnValueOnce(result.promise);
    const running = controller.runBulkImages();
    changed.mockClear();
    controller.stopBulkImages();
    controller.stopBulkImages();
    expect(changed).toHaveBeenCalledOnce();
    result.resolve("registered");
    await running;
    expect(controller.state.bulkRun).toMatchObject({ done: 1, stopping: true, stopped: false });
    expect(controller.state.notice).toContain("完了しました。1 / 1 件を処理");
    changed.mockClear();
    controller.stopBulkImages();
    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps operations blocked until the final list reload settles", async () => {
    const { api, controller, changed } = await setupBulk();
    const reload = deferred<ListState>();
    api.getList.mockReturnValueOnce(reload.promise);
    const running = controller.runBulkImages();
    await vi.waitFor(() => expect(api.getList).toHaveBeenCalledOnce());
    expect(controller.state.bulkRun?.running).toBe(false);
    expect(controller.state.busy).toBe(true);
    changed.mockClear();
    controller.stopBulkImages();
    controller.closeModal();
    await controller.navigate("ranking");
    await controller.runBulkImages();
    expect(changed).not.toHaveBeenCalled();
    expect(controller.state.modal).toEqual({ kind: "bulk-image" });
    expect(controller.state.view).toBe("items");
    expect(api.autoRegisterImage).toHaveBeenCalledTimes(2);
    reload.resolve(list());
    await running;
    expect(controller.state.busy).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("keeps the refreshed active list when its summary refresh fails", async () => {
    const { api, controller } = await setupBulk();
    const latest = list();
    latest.revision += 1;
    latest.items[0]!.image = { path: "registered.png", sourceUrl: null };
    api.getList.mockResolvedValueOnce(latest);
    api.listSummaries.mockRejectedValueOnce(new Error("summaries failed"));
    await controller.runBulkImages();
    expect(controller.state.active).toEqual(latest);
    expect(controller.state.error).toBe("リストを再取得できませんでした: summaries failed");
    expect(controller.state.notice).toContain("中断しました。2 / 2 件を処理");
    expect(controller.state.busy).toBe(false);
  });

  it("recovers a deleted list and retains the bulk result and reload error", async () => {
    const { api, controller } = await setupBulk();
    api.getList.mockRejectedValueOnce(new Error("リストが見つかりません。"));
    api.listSummaries.mockResolvedValue([summary(list(2))]);
    await controller.runBulkImages();
    expect(controller.state.active?.id).toBe(2);
    expect(controller.state.modal).toBeNull();
    expect(controller.state.bulkRun).toMatchObject({ done: 2, skipped: 2, running: false });
    expect(controller.state.error).toContain("リストを再取得できませんでした:");
    expect(controller.state.notice).toContain("中断しました。2 / 2 件を処理");
    expect(controller.state.busy).toBe(false);
  });
});

describe("search verification across concurrent changes", () => {
  function setup() {
    const api = backend();
    api.searchSettings.mockResolvedValue({
      ...openAiSettings,
      braveConfigured: true,
      ...catalog,
      openaiConfigured: true,
      verifiedProviders: ["brave", "openai"],
      defaultProvider: "brave",
    });
    const controller = new AppController(api, vi.fn());
    return { api, controller };
  }

  it.each(["brave", "model"] as const)(
    "ignores a delayed success and excludes a pending or edited %s connection",
    async (field) => {
      const { api, controller } = setup();
      await controller.initialize();
      await controller.navigate("settings");
      const provider = field === "model" ? "openai" : "brave";
      let finish!: () => void;
      api.testSearchConnection.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const test = controller.testSearchConnection(provider);
      expect(controller.availableBulkProviders()).not.toContain(provider);
      expect(controller.availableBulkProviders()).toContain(
        provider === "openai" ? "brave" : "openai",
      );
      await controller.testSearchConnection(provider);
      expect(api.testSearchConnection).toHaveBeenCalledOnce();
      controller.editSearchSetting(field, field === "model" ? "replacement-model" : "new-value");
      await controller.flushSettings();
      finish();
      await test;
      expect(controller.availableBulkProviders()).not.toContain(provider);
      expect(controller.availableBulkProviders()).toContain(
        provider === "openai" ? "brave" : "openai",
      );
      await controller.testSearchConnection(provider);
      expect(controller.availableBulkProviders()).toContain(provider);
    },
  );

  it("serializes saves, preserves edits during writes and probes only after the last save", async () => {
    const { api, controller } = setup();
    await controller.navigate("settings");
    let finish!: () => void;
    api.setApiKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    controller.editSearchSetting("brave", "first");
    const writing = controller.flushSettings();
    controller.editSearchSetting("brave", "second");
    controller.editSearchSetting("brave", "final");
    controller.editSearchSetting("openai", "other");
    const testing = controller.testSearchConnection("brave");
    expect(api.setApiKey.mock.calls).toEqual([["brave", "first"]]);
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    finish();
    await writing;
    await testing;
    expect(api.setApiKey.mock.calls).toEqual([
      ["brave", "first"],
      ["brave", "final"],
      ["openai", "other"],
    ]);
    expect(api.testSearchConnection).toHaveBeenCalledExactlyOnceWith("brave", null);
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    controller.editSearchSetting("brave", "");
    await controller.flushSettings();
    expect(controller.availableBulkProviders()).toEqual([]);
    expect(controller.state.settings?.openaiConfigured).toBe(true);
  });

  it("holds close from the first keystroke through the last queued write", async () => {
    const api = backend();
    const status = vi.fn();
    const controller = new AppController(api, vi.fn(), status);
    await controller.navigate("settings");
    let finish!: () => void;
    api.setApiKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    controller.editSearchSetting("brave", "first");
    expect(status.mock.calls).toEqual([["pending"]]);
    const writing = controller.flushSettings();
    controller.editSearchSetting("openai", "last");
    finish();
    await writing;
    expect(status.mock.calls).toEqual([["pending"]]);
    await controller.flushSettings();
    expect(status.mock.calls).toEqual([["pending"], ["saved"]]);
    api.setApiKey.mockRejectedValueOnce(new Error("access denied"));
    controller.editSearchSetting("openai", "replacement");
    await controller.flushSettings();
    expect(status).toHaveBeenLastCalledWith("failed");
  });

  it("preserves a queued mode switch while an API key write is in flight", async () => {
    const { api, controller } = setup();
    await controller.navigate("settings");
    let finish!: () => void;
    api.setApiKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      ...catalog,
      braveConfigured: false,
      defaultProvider: "openai",
      openaiConfigured: true,
      openaiAuthMode: "chatgpt",
      chatgptConnected: true,
      chatgptSharing: true,
      chatgptActiveProfile: "picked",
    });
    controller.editSearchSetting("openai", "key");
    const writing = controller.flushSettings();
    const changing = controller.changeOpenAiAuthMode("chatgpt");
    finish();
    await Promise.all([writing, changing]);
    expect(api.saveOpenAiSettings).toHaveBeenCalledExactlyOnceWith(null, "chatgpt", null);
    expect(controller.state.openaiAuthMode).toBe("chatgpt");
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(controller.state.drafts.openaiKey).toBe("");
  });

  it("does not send a model from the previous mode when switching after an automatic read", async () => {
    const { api, controller } = setup();
    await controller.navigate("settings");
    api.searchSettings.mockResolvedValueOnce({
      ...openAiSettings,
      braveConfigured: false,
      defaultProvider: "brave",
      openaiAuthMode: "chatgpt",
      openaiConfigured: true,
      chatgptConnected: true,
      chatgptSharing: true,
      ...catalog,
    });
    await controller.changeOpenAiAuthMode("chatgpt");
    expect(api.saveOpenAiSettings).toHaveBeenCalledExactlyOnceWith(null, "chatgpt", null);
    expect(api.searchSettings.mock.calls).toEqual([[], [true]]);
    expect(controller.state.drafts.openaiModel).toBe("saved-model");
    expect(controller.state.checkedProviders).toEqual(["brave", "openai"]);
  });

  it("prevents stale reads during a test and handles unrelated search rejection independently", async () => {
    const { api, controller } = setup();
    await controller.initialize();
    await controller.navigate("settings");
    let finish!: () => void;
    api.testSearchConnection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const testing = controller.testSearchConnection("openai");
    controller.closeSettings();
    await controller.navigate("settings");
    expect(api.searchSettings).toHaveBeenCalledOnce();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
    await controller.navigate("items");
    await controller.openModal({ kind: "image", itemId: 11 });
    api.searchImages.mockImplementationOnce(async () => {
      finish();
      await testing;
      throw new SearchConnectionError("authorization rejected");
    });
    await controller.searchImages();
    expect(api.searchImages).toHaveBeenCalledOnce();
    expect(controller.availableBulkProviders()).toEqual(["openai"]);
  });

  it("revokes only OpenAI on catalog auth rejection and keeps it on network failure", async () => {
    const { api, controller } = setup();
    await controller.navigate("settings");
    api.openAiModels
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new SearchConnectionError("auth"));
    await controller.refreshOpenAiModels();
    expect(controller.availableBulkProviders()).toContain("openai");
    await controller.refreshOpenAiModels();
    expect(controller.availableBulkProviders()).toEqual(["brave"]);
  });

  it("never tests the old key after a rejected autosave or leaks its diagnostic", async () => {
    const { api, controller } = setup();
    await controller.navigate("settings");
    api.setApiKey.mockRejectedValueOnce(new Error("do-not-display"));
    controller.editSearchSetting("brave", "do-not-display");
    await controller.testSearchConnection("brave");
    expect(controller.state.settingErrors.brave).toContain("保存できませんでした");
    expect(controller.state.settingErrors.brave).not.toContain("do-not-display");
    expect(api.testSearchConnection).not.toHaveBeenCalled();
    expect(controller.availableBulkProviders()).toEqual(["openai"]);
  });

  it.each(["manual", "bulk"] as const)(
    "removes only the rejected provider after %s search loses authorization",
    async (kind) => {
      const { api, controller } = setup();
      await controller.initialize();
      await controller.navigate("settings");
      await controller.navigate("items");
      const error = new SearchConnectionError("画像検索の設定で疎通テストを実行してください。");
      if (kind === "manual") {
        api.searchImages.mockRejectedValueOnce(error);
        await controller.openModal({ kind: "image", itemId: 11 });
        await controller.searchImages();
        expect(api.searchImages).toHaveBeenCalledOnce();
      } else {
        api.autoRegisterImage.mockRejectedValueOnce(error);
        controller.openBulkImages();
        controller.state.bulkProvider = "brave";
        await controller.runBulkImages();
        expect(api.autoRegisterImage).toHaveBeenCalledOnce();
      }
      expect(controller.availableBulkProviders()).toEqual(["openai"]);
    },
  );
});
