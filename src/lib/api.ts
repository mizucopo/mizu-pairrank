import { invoke } from "@tauri-apps/api/core";

import { SearchConnectionError, type AppApi } from "./types.js";

async function invokeSearch<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (
      typeof error === "object" &&
      error &&
      "message" in error &&
      typeof error.message === "string" &&
      "connectionInvalid" in error
    ) {
      if (error.connectionInvalid === true)
        throw new SearchConnectionError(error.message, { cause: error });
      throw new Error(error.message, { cause: error });
    }
    throw error;
  }
}

export const api: AppApi = {
  listSummaries: () => invoke("list_summaries"),
  getList: (listId) => invoke("get_list", { listId }),
  createList: (name) => invoke("create_list", { name }),
  duplicateList: (listId) => invoke("duplicate_list", { listId }),
  exportList: (listId, includeImages) => invoke("export_list", { listId, includeImages }),
  reportImages: (listId, expectedRevision, itemIds) =>
    invoke("report_images", { listId, expectedRevision, itemIds }),
  saveReport: (format, bytes, view) =>
    invoke("save_report", bytes, {
      headers: { "x-pairrank-report-format": format, "x-pairrank-report-view": view },
    }),
  importList: () => invoke("import_list"),
  renameList: (listId, name) => invoke("rename_list", { listId, name }),
  deleteList: (listId) => invoke("delete_list", { listId }),
  addItems: (listId, names) => invoke("add_items", { listId, names }),
  renameItem: (listId, itemId, name) => invoke("rename_item", { listId, itemId, name }),
  deleteItem: (listId, itemId) => invoke("delete_item", { listId, itemId }),
  createTag: (listId, name, itemId) =>
    invoke("create_tag", { listId, name, itemId: itemId ?? null }),
  renameTag: (listId, tagId, name) => invoke("rename_tag", { listId, tagId, name }),
  deleteTag: (listId, tagId) => invoke("delete_tag", { listId, tagId }),
  setItemTag: (listId, itemId, tagId, assigned) =>
    invoke("set_item_tag", { listId, itemId, tagId, assigned }),
  resumeList: (listId) => invoke("resume_list", { listId }),
  resetComparisons: (listId) => invoke("reset_comparisons", { listId }),
  nextPair: (listId, excludedPairs = [], expectedRevision) =>
    invoke("next_pair", { listId, excludedPairs, expectedRevision }),
  answer: (pair, preference) =>
    invoke("answer", {
      listId: pair.listId,
      aId: pair.a.id,
      bId: pair.b.id,
      preference,
      expectedRevision: pair.revision,
    }),
  undoAnswer: (listId, expectedRevision) => invoke("undo_answer", { listId, expectedRevision }),
  searchSettings: (openaiOnly = false) => invoke("search_settings", { openaiOnly }),
  testSearchConnection: (provider, expectedOpenai) =>
    invoke("test_search_connection", { provider, expectedOpenai }),
  setApiKey: (provider, key) => invoke("set_api_key", { provider, key }),
  saveOpenAiSettings: (model, authMode, catalogId) =>
    invoke("save_openai_settings", { model, authMode, catalogId }),
  openAiModels: (authMode, profileId, catalogId) =>
    invokeSearch("openai_models", { authMode, profileId, catalogId }),
  connectChatGpt: (newAccount) => invoke("connect_chatgpt", { newAccount }),
  selectChatGptProfile: (profileId) => invoke("select_chatgpt_profile", { profileId }),
  disconnectChatGpt: () => invoke("disconnect_chatgpt"),
  openChatGptUsage: () => invoke("open_chatgpt_usage"),
  searchImages: (provider, query) => invokeSearch("search_images", { provider, query }),
  autoRegisterImage: (listId, itemId, provider) =>
    invokeSearch("auto_register_image", { listId, itemId, provider }),
  setLocalImage: (listId, itemId) => invoke("set_local_image", { listId, itemId }),
  setRemoteImage: (listId, itemId, candidate) =>
    invoke("set_remote_image", { listId, itemId, candidate }),
  removeImage: (listId, itemId) => invoke("remove_image", { listId, itemId }),
};
