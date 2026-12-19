// @vitest-environment happy-dom

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../src/lib/api.js";
import { languageStorageKey } from "../src/lib/i18n.js";
import { mountApp } from "../src/main.js";

async function offerUpdate() {
  const download = vi.fn().mockResolvedValue(null);
  const skip = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isTauri", true);
  mockIPC((command, args) => {
    switch (command) {
      case "list_summaries":
        return [];
      case "plugin:app|version":
        return "1.2.2";
      case "check_update":
        return { rid: 7, currentVersion: "1.2.2", version: "1.2.4+build.7" };
      case "download_update":
        return download(args);
      case "skip_update":
        return skip(args);
    }
  });
  const root = document.createElement("div");
  document.body.append(root);
  const controller = mountApp(root, api);
  await controller.initialize();
  const dialog = await vi.waitFor(() => {
    const prompt = document.querySelector<HTMLDialogElement>("#app-update-dialog[open]");
    if (!prompt) throw new Error("Missing update offer");
    return prompt;
  });
  async function changeLanguage(language: string) {
    await controller.navigate("settings");
    const select = root.querySelector<HTMLSelectElement>("#app-language")!;
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await controller.navigate("items");
  }
  const status = dialog.querySelector<HTMLElement>("[role=status]")!;
  const save = dialog.querySelector<HTMLButtonElement>(".app-update-primary")!;
  return { dialog, status, save, changeLanguage, download, skip };
}

afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  localStorage.clear();
});

describe("localized update offers", () => {
  it.each([
    ["ja", "en-US", "ja"],
    ["en", "ja-JP", "en"],
    ["system", "en-GB", "en"],
    ["system", "ja-JP", "ja"],
  ])("uses %s with system language %s", async (preference, language, locale) => {
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["fr-FR", language]);
    localStorage.setItem(languageStorageKey, preference);
    const { dialog, skip } = await offerUpdate();
    const english = locale === "en";
    expect(dialog.lang).toBe(locale);
    expect(dialog.querySelector("header p")?.textContent).toBe(
      english ? "Software update" : "アップデート",
    );
    expect(dialog.querySelector("h2")?.textContent).toBe(
      english ? "A new version is available" : "新しいバージョンがあります",
    );
    expect([...dialog.querySelectorAll("dt, dd")].map((node) => node.textContent)).toEqual([
      english ? "Current version" : "現在のバージョン",
      "1.2.2",
      english ? "New version" : "新しいバージョン",
      "1.2.4+build.7",
    ]);
    const note = dialog.querySelector("[role=note]")?.textContent;
    expect(note).toContain(
      english ? "Extract and install the update manually" : "展開とインストールは手動",
    );
    expect([...dialog.querySelectorAll("footer button")].map((item) => item.textContent)).toEqual(
      english
        ? ["Skip this version", "Later", "Download ZIP"]
        : ["このバージョンはスキップ", "あとで", "ZIP をダウンロード"],
    );
    const close = dialog.querySelector<HTMLButtonElement>("header button")!;
    expect(close.getAttribute("aria-label")).toBe(english ? "Close" : "閉じる");
    close.click();
    expect(dialog.isConnected).toBe(false);
    expect(skip).not.toHaveBeenCalled();
  });

  it("translates a failed skip and retries only on request", async () => {
    const { dialog, changeLanguage, skip, status } = await offerUpdate();
    const button = dialog.querySelector<HTMLButtonElement>(".app-update-skip")!;
    skip.mockRejectedValueOnce(new Error("write failed"));
    button.click();
    await vi.waitFor(() => expect(status.textContent).toContain("保存できません"));
    await changeLanguage("en");
    expect(button.textContent).toBe("Skip this version");
    expect(status.textContent).toBe("Could not save the version to skip.");
    expect(skip).toHaveBeenCalledOnce();
    button.click();
    await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(skip).toHaveBeenLastCalledWith({ rid: 7, version: "1.2.4+build.7" });
  });

  it("keeps cancellation silent across languages and preserves the saved path on retry", async () => {
    const { dialog, status, save, changeLanguage, download } = await offerUpdate();
    save.click();
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    expect(status.textContent).toBe("");
    await changeLanguage("en");
    expect(status.textContent).toBe("");
    expect(save.textContent).toBe("Download ZIP");
    expect(save.disabled).toBe(false);
    const path = "/Downloads/テスト {path} $&.zip";
    download.mockResolvedValueOnce(path);
    save.click();
    expect(status.textContent).toBe("Downloading…");
    expect(save.disabled).toBe(true);
    await vi.waitFor(() => expect(status.textContent).toBe(`ZIP saved to ${path}`));
    expect(dialog.querySelector("[autofocus]")?.textContent).toBe("Close");
    await changeLanguage("ja");
    expect(status.textContent).toBe(`ZIP を保存しました。${path}`);
    expect(save.disabled).toBe(true);
    expect(download).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenLastCalledWith({ rid: 7 });
  });

  it.each([
    ["このアップデートは利用できません。", "This update is unavailable."],
    [
      "この OS とアーキテクチャに対応する ZIP がありません。",
      "No ZIP is available for this operating system and architecture.",
    ],
    [
      "配布元に接続できませんでした。もう一度お試しください。",
      "Could not connect to the download server. Try again.",
    ],
    [
      "配布 ZIP のサイズまたは SHA-256 を確認できませんでした。",
      "Could not verify the ZIP file size or SHA-256 digest.",
    ],
    [
      "選択した場所に ZIP を保存できませんでした。",
      "Could not save the ZIP to the selected location.",
    ],
    [
      "同名のファイルがあります。別の名前か場所を選んでください。",
      "A file with this name already exists. Choose a different name or location.",
    ],
    ["ダウンロードをキャンセルしました。", "Download canceled."],
    [
      "最新版が変わりました。アプリを開き直して確認してください。",
      "The latest version has changed. Reopen the app to check again.",
    ],
    ["ファイル名の末尾に .zip を指定してください。", "The file name must end in .zip."],
    [new Error("raw diagnostics"), "Could not download the ZIP."],
    ["未登録のエラー", "Could not download the ZIP."],
  ] as const)("retranslates ZIP download failure (%s)", async (error, message) => {
    const { download, save, status, changeLanguage } = await offerUpdate();
    download.mockRejectedValueOnce(error);
    save.click();
    expect(status.textContent).toBe("ダウンロード中…");
    expect(save.disabled).toBe(true);
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    expect(status.textContent).toBe(
      message === "Could not download the ZIP." ? "ZIP をダウンロードできませんでした。" : error,
    );
    await changeLanguage("en");
    expect(status.textContent).toBe(message);
    expect(download).toHaveBeenCalledOnce();
  });
});
