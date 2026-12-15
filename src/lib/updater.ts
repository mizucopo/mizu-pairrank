import { invoke, Resource } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";

import { localizeBackendError } from "./backend-i18n.js";
import { getLocale, t } from "./i18n.js";
import { backendEn } from "./locales/backend-en.js";
import { shouldOfferUpdate, skipUpdate } from "./update-preferences.js";

function button(): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  return element;
}

function updateDialog(update: Update, isBusy: () => boolean) {
  const dialog = document.createElement("dialog");
  const title = document.createElement("h2");
  const versions = document.createElement("p");
  const notice = navigator.platform.startsWith("Mac") ? document.createElement("p") : null;
  const status = document.createElement("p");
  const later = button();
  const skip = button();
  const apply = button();
  const close = button();
  const actions = [later, skip, apply, close];
  const actionRow = document.createElement("div");
  actionRow.className = "form-actions update-actions";
  actionRow.append(...actions);

  title.id = "tauri-updater-title";
  status.setAttribute("role", "status");
  dialog.setAttribute("aria-labelledby", title.id);
  dialog.append(title, versions);
  if (notice) dialog.append(notice);
  dialog.append(status, actionRow);

  // The user can change languages while the prompt is paused, including after a failure.
  let statusMessage = "";
  function setStatus(message: string): void {
    statusMessage = message;
    status.textContent = localizeBackendError(t(message));
  }

  function show(): void {
    const locale = getLocale();
    if (dialog.lang !== locale) {
      dialog.lang = locale;
      title.textContent = t("アップデート");
      versions.textContent = t("現在のバージョン {current} → {next}", {
        current: update.currentVersion,
        next: update.version,
      });
      if (notice) {
        notice.textContent = t(
          "更新後に macOS が起動を止めた場合は、配布元を確認してから新版の起動を許可してください。",
        );
      }
      later.textContent = t("あとで");
      skip.textContent = t("このバージョンはスキップ");
      apply.textContent = t("更新して再起動");
      close.textContent = t("閉じる");
      setStatus(statusMessage);
    }
    if (!dialog.open) dialog.showModal();
  }

  let processing = false;
  let interrupted = false;
  let download: Resource | undefined;
  function setProcessing(value: boolean): void {
    processing = value;
    for (const action of actions) action.disabled = value;
  }

  function dismiss(): void {
    dialog.remove();
    void download?.close().catch(() => {});
    void update.close().catch(() => {});
  }

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!processing) dismiss();
  });
  later.addEventListener("click", dismiss);
  close.addEventListener("click", dismiss);

  async function saveSkip(): Promise<void> {
    if (processing || !dialog.open) return;
    setProcessing(true);
    try {
      await skipUpdate(update);
      dismiss();
    } catch {
      setStatus("スキップするバージョンを保存できませんでした。");
      setProcessing(false);
    }
  }

  async function applyUpdate(): Promise<void> {
    if (processing || !dialog.open || isBusy()) return;
    setProcessing(true);
    interrupted = false;
    setStatus("アップデート中…");
    try {
      download ??= new Resource(await invoke<number>("download_update", { rid: update.rid }));
      if (interrupted || isBusy()) {
        setStatus("作業が終わってから、もう一度更新を選んでください。");
        return;
      }
      await invoke("install_update", { rid: download.rid });
    } catch (error) {
      setStatus(
        typeof error === "string" && Object.hasOwn(backendEn, error)
          ? error
          : "アップデートを適用できませんでした。",
      );
    } finally {
      setProcessing(false);
    }
  }

  skip.addEventListener("click", () => void saveSkip());
  apply.addEventListener("click", () => void applyUpdate());
  return {
    dialog,
    show,
    pause() {
      interrupted = true;
      if (dialog.open) dialog.close();
    },
  };
}

// Call once after mounting the main window. Call the returned function whenever busy state changes.
export function startUpdater(isBusy: () => boolean): () => void {
  let pending: Update | null = null;
  let prompt: ReturnType<typeof updateDialog> | undefined;
  const refresh = (): void => {
    if (isBusy()) {
      prompt?.pause();
    } else if (pending) {
      prompt = updateDialog(pending, isBusy);
      pending = null;
      document.body.append(prompt.dialog);
      prompt.show();
    } else if (prompt?.dialog.isConnected) {
      prompt.show();
    }
  };

  async function checkOnce(): Promise<void> {
    let update: Update | null = null;
    try {
      update = await check({ timeout: 5_000 });
      if (!update) return;
      if (await shouldOfferUpdate(update)) {
        pending = update;
        refresh();
        return;
      }
    } catch {
      // Startup checks are best effort.
    }
    await update?.close().catch(() => {});
  }

  void checkOnce();
  return refresh;
}
