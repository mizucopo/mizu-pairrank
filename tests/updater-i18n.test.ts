// @vitest-environment happy-dom

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../src/lib/api.js";
import { languageStorageKey } from "../src/lib/i18n.js";
import { mountApp } from "../src/main.js";

async function offerUpdate() {
  const download = vi.fn().mockResolvedValue(11);
  const install = vi.fn().mockResolvedValue(undefined);
  const skip = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isTauri", true);
  mockIPC((command, args) => {
    switch (command) {
      case "list_summaries":
        return [];
      case "plugin:app|version":
        return "1.2.2";
      case "plugin:updater|check":
        return { rid: 7, currentVersion: "1.2.2", version: "1.2.4+build.7" };
      case "should_offer_update":
        return true;
      case "download_update":
        return download(args);
      case "install_update":
        return install(args);
      case "skip_update":
        return skip(args);
    }
  });
  const root = document.createElement("div");
  document.body.append(root);
  const controller = mountApp(root, api);
  await controller.initialize();
  await controller.navigate("settings");
  const dialog = await vi.waitFor(() => {
    const prompt = document.querySelector<HTMLDialogElement>("dialog[open]");
    if (!prompt) throw new Error("Missing update offer");
    return prompt;
  });
  function changeLanguage(language: string) {
    const select = root.querySelector<HTMLSelectElement>("#app-language")!;
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const status = dialog.querySelector<HTMLElement>("[role=status]")!;
  const apply = dialog.querySelector<HTMLButtonElement>(".app-update-primary")!;
  return { dialog, status, apply, controller, changeLanguage, download, install, skip };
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
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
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
    expect(note).toContain(english ? "If macOS blocks" : "更新後に macOS が起動を止めた場合");
    expect(note).toContain("Mizu Pairrank");
    expect([...dialog.querySelectorAll("footer button")].map((item) => item.textContent)).toEqual(
      english
        ? ["Skip this version", "Later", "Update and restart"]
        : ["このバージョンはスキップ", "あとで", "更新して再起動"],
    );
    const close = dialog.querySelector<HTMLButtonElement>("header button")!;
    expect(close.getAttribute("aria-label")).toBe(english ? "Close" : "閉じる");
    close.click();
    expect(dialog.isConnected).toBe(false);
    expect(skip).not.toHaveBeenCalled();
  });

  it("translates a failed skip and retries only on request", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const { dialog, changeLanguage, skip, status } = await offerUpdate();
    expect(dialog.textContent).not.toContain("macOS");
    const button = dialog.querySelector<HTMLButtonElement>(".app-update-skip")!;
    skip.mockRejectedValueOnce(new Error("write failed"));
    button.click();
    await vi.waitFor(() => expect(status.textContent).toContain("保存できません"));
    changeLanguage("en");
    expect(button.textContent).toBe("Skip this version");
    expect(status.textContent).toBe("Could not save the version to skip.");
    expect(skip).toHaveBeenCalledOnce();
    button.click();
    await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(skip).toHaveBeenLastCalledWith({ rid: 7, version: "1.2.4+build.7" });
  });

  it("relocalizes an interrupted download and reuses it after confirmation", async () => {
    const { controller, dialog, status, apply, changeLanguage, download, install } =
      await offerUpdate();
    apply.click();
    await controller.openModal({ kind: "create-list" });
    expect(dialog.open).toBe(false);
    await vi.waitFor(() => expect(status.textContent).toContain("作業が終わってから"));
    changeLanguage("en");
    controller.closeModal();
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).not.toMatch(/[ぁ-んァ-ヶ一-龯]/u);
    expect(status.textContent).toContain("Finish your work");
    expect(install).not.toHaveBeenCalled();
    apply.click();
    expect(download).toHaveBeenCalledExactlyOnceWith({ rid: 7 });
    expect(install).toHaveBeenCalledExactlyOnceWith({ rid: 11 });
  });

  it.each([
    ["download", "このアップデートは利用できません。", "This update is unavailable."],
    ["download", "アップデート中です。", "An update is already in progress."],
    [
      "install",
      "作業または別の更新が終わってから、もう一度更新を選んでください。",
      "Wait for other tasks or updates to finish, then try again.",
    ],
    [
      "install",
      "更新を完了できませんでした。アプリを終了し、管理者に公式リリースの macOS 用 ZIP からの手動更新を依頼してください。",
      "Could not finish the update. Quit the app and ask an administrator to update it manually using the macOS ZIP from the official release.",
    ],
    [
      "install",
      "更新済みです。アプリを終了して手動で開いてください。",
      "The update is installed. Quit the app and reopen it manually.",
    ],
    ["install", "アップデートを適用できませんでした。", "Could not apply the update."],
    ["download", new Error("invalid signature"), "Could not apply the update."],
    ["install", "未登録のエラー", "Could not apply the update."],
  ] as const)("retranslates progress and %s failure (%s)", async (stage, error, message) => {
    const offer = await offerUpdate();
    const { status, apply, changeLanguage } = offer;
    offer[stage].mockRejectedValueOnce(error);
    apply.click();
    expect(status.textContent).toBe("アップデート中…");
    changeLanguage("en");
    expect(status.textContent).toBe("Updating…");
    expect(apply.disabled).toBe(true);
    await vi.waitFor(() => expect(status.textContent).toBe(message));
    expect(apply.disabled).toBe(false);
    changeLanguage("ja");
    expect(status.textContent).toBe(
      message === "Could not apply the update." ? "アップデートを適用できませんでした。" : error,
    );
    expect(offer[stage]).toHaveBeenCalledOnce();
  });
});
