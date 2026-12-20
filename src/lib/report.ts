import { getLocale, t } from "./i18n.js";
import { escapeHtml } from "./html.js";
import { matchesSelectedTags } from "./tag-filter.js";
import { tierRows } from "./tier.js";
import type { TierRow } from "./tier.js";
import type { Item, ListState, ReportView } from "./types.js";

export type ReportEntry = {
  name: string;
  rank: number;
  tier: TierRow["label"];
  tagNames: string[];
  image: string | null;
  mu: number;
  sigma: number;
  comparisonCount: number;
};

export type ReportTier = { label: TierRow["label"]; entries: ReportEntry[] };

export type Report = {
  title: string;
  comparisonCount: number;
  itemCount: number;
  matchingCount: number;
  view: ReportView;
  selectedTagNames: string[];
  entries: ReportEntry[];
  tiers: ReportTier[];
};

// Dimensions are CSS pixels. The PDF renderer converts them to points for A4.
export const reportStyle = {
  page: "#faf9f5",
  text: "#283126",
  muted: "#67705f",
  surface: "#fff",
  border: "#e0e4db",
  header: "#eef1e9",
  image: "#f0f1ed",
  placeholder: "#899181",
  font: { title: 28, heading: 20, body: 14, note: 12 },
  column: { rank: 52, image: 72, rating: 70, count: 76, tier: 58 },
  thumbnail: 52,
  compactThumbnail: 40,
} as const;

export function rankingHeaders(): string[] {
  return [t("順位"), t("画像"), t("項目"), t("評価"), "σ", t("比較")];
}

export function reportNote(view: ReportView): string {
  return view === "ranking"
    ? t("推定評価の高い順。評価が同じ場合は登録順です。タグ別の順位は表示項目で振り直しています。")
    : t(
        "リスト全体の評価の最高値から最低値までを5等分。各 Tier は左ほど上位です。全項目が同じ評価のときは C に表示します。",
      );
}

export const tierPalette: Record<TierRow["label"], { background: string; color: string }> = {
  S: { background: "#f5ebd8", color: "#8d682e" },
  A: { background: "#f7e1d6", color: "#9b4b2c" },
  B: { background: "#e4efdb", color: "#496c32" },
  C: { background: "#dcecf4", color: "#2b617a" },
  D: { background: "#e9e2f4", color: "#68508a" },
};

export function matchingItems(items: readonly Item[], selectedTagIds: readonly number[]): Item[] {
  return items.filter((item) => matchesSelectedTags(item.tagIds, selectedTagIds));
}

export function createReport(
  list: ListState,
  view: ReportView,
  selectedTagIds: readonly number[],
  images: Readonly<Record<string, string>> = {},
): Report {
  // Classification always uses the full list's range, then applies the visible filter.
  const rows = tierRows(list.items);
  const tierByItem = new Map<Item, TierRow["label"]>();
  for (const { label, entries } of rows)
    for (const { item } of entries) tierByItem.set(item, label);
  const tagNames = new Map(list.tags.map((tag) => [tag.id, tag.name]));
  const visible = matchingItems(list.items, selectedTagIds);
  const entries = visible.map((item, index): ReportEntry => {
    const image = images[String(item.id)];
    return {
      name: item.name,
      rank: index + 1,
      tier: tierByItem.get(item)!,
      tagNames: item.tagIds.flatMap((id) => tagNames.get(id) ?? []),
      // Export only native PNG data; local references and source URLs never enter a report.
      image: image && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image) ? image : null,
      mu: item.rating.mu,
      sigma: item.rating.sigma,
      comparisonCount: item.comparisonCount,
    };
  });
  return {
    title: list.name,
    comparisonCount: list.comparisonCount,
    itemCount: list.items.length,
    matchingCount: entries.length,
    view,
    selectedTagNames: list.tags
      .filter((tag) => selectedTagIds.includes(tag.id))
      .map((tag) => tag.name),
    entries,
    tiers: rows.map(({ label }) => ({
      label,
      entries: entries.filter((entry) => entry.tier === label),
    })),
  };
}

function markdownText(text: string): string {
  // Keep each value on one line and backslash-escape CommonMark's ASCII punctuation.
  return text.replace(/\r\n|[\r\n\u2028\u2029]/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

function markdownTags(names: string[]): string {
  const none = t("なし");
  if (!names.length) return none;
  const separator = getLocale() === "ja" ? "・" : ", ";
  return names
    .map((name) => {
      if (name === none || name.includes(separator.trim()) || name.includes('"'))
        return `"${markdownText(name.replaceAll('"', '""'))}"`;
      return markdownText(name);
    })
    .join(separator);
}

function markdownItem(entry: ReportEntry): string {
  return (
    "- " +
    t("{rank}位: {name}（Tier {tier}、タグ: {tags}）", {
      rank: entry.rank,
      name: markdownText(entry.name),
      tier: entry.tier,
      tags: markdownTags(entry.tagNames),
    })
  );
}

export function reportMarkdown(report: Report): string {
  const filter = t(
    report.selectedTagNames.length > 1 ? "絞り込み: {tags}（すべて一致）" : "絞り込み: {tags}",
    { tags: markdownTags(report.selectedTagNames) },
  );
  const blocks = [
    `# ${markdownText(report.title)}`,
    filter,
    `## ${t(report.view === "ranking" ? "ランキング" : "Tier 表")}`,
  ];
  if (!report.matchingCount) {
    blocks.push(
      t(
        report.selectedTagNames.length
          ? "選択したタグをすべて持つ項目はありません。"
          : "項目はありません。",
      ),
    );
  } else if (report.view === "ranking") {
    blocks.push(report.entries.map(markdownItem).join("\n"));
  } else {
    for (const { label, entries } of report.tiers)
      blocks.push(
        `### ${label}`,
        entries.length ? entries.map(markdownItem).join("\n") : t("項目なし"),
      );
  }
  return blocks.join("\n\n") + "\n";
}

const e = escapeHtml;
const fixed = (value: number): string => value.toFixed(2);

function picture(entry: ReportEntry): string {
  return entry.image
    ? `<img class="item-image" src="${e(entry.image)}" alt="${e(entry.name)}" />`
    : '<span class="item-image placeholder" aria-hidden="true">—</span>';
}

function rankingHtml(report: Report): string {
  return `<table class="ranking"><caption>${e(t("あなたのランキング"))}</caption><colgroup><col class="rank" /><col class="image" /><col /><col class="rating" /><col class="rating" /><col class="count" /></colgroup><thead><tr>${rankingHeaders()
    .map((header) => `<th scope="col">${e(header)}</th>`)
    .join("")}</tr></thead><tbody>${report.entries
    .map(
      (entry) =>
        `<tr><th scope="row">${entry.rank}</th><td>${picture(entry)}</td><td class="name">${e(entry.name)}</td><td>${fixed(entry.mu)}</td><td>${fixed(entry.sigma)}</td><td>${e(t("{count} 回", { count: entry.comparisonCount }))}</td></tr>`,
    )
    .join("")}</tbody></table><p class="note">${e(reportNote("ranking"))}</p>`;
}

function tierHtml(report: Report): string {
  return `<h2>${e(t("あなたの Tier 表"))}</h2><div class="tiers">${report.tiers
    .map(
      ({ label, entries }) =>
        `<section class="tier"><h3 style="background:${tierPalette[label].background};color:${tierPalette[label].color}">${label}</h3>${
          entries.length
            ? `<ol class="tier-items">${entries.map((entry) => `<li>${picture(entry)}<span class="name">${e(entry.name)}</span></li>`).join("")}</ol>`
            : `<p class="tier-empty">${e(t("項目なし"))}</p>`
        }</section>`,
    )
    .join("")}</div><p class="note">${e(reportNote("tier"))}</p>`;
}

export function reportHtml(report: Report): string {
  const style = reportStyle;
  const title = t(report.view === "ranking" ? "ランキング" : "Tier 表");
  const tags = report.selectedTagNames.length
    ? `<p class="tags">${e(t("選択したタグ: {tags}（すべて一致）", { tags: report.selectedTagNames.join(" / ") }))}</p>`
    : "";
  let content: string;
  if (!report.matchingCount) {
    content = `<h2>${e(t(report.view === "ranking" ? "あなたのランキング" : "あなたの Tier 表"))}</h2><p class="empty">${e(t(report.selectedTagNames.length ? "選択したタグをすべて持つ項目はありません。" : "項目はありません。"))}</p>`;
  } else {
    content = report.view === "ranking" ? rankingHtml(report) : tierHtml(report);
  }
  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'" />
<title>${e(report.title)} — ${title}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:${style.page};color:${style.text};font:${style.font.body}px/1.6 system-ui,sans-serif}main{max-width:1100px;margin:0 auto;padding:32px}h1{font-size:${style.font.title}px;line-height:1.4;margin:0 0 8px;overflow-wrap:anywhere;white-space:pre-wrap}h2,caption{font-size:${style.font.heading}px;font-weight:600;text-align:left;margin:24px 0 12px}.summary,.tags,.note,.tier-empty{color:${style.muted}}.tags,.name{overflow-wrap:anywhere;white-space:pre-wrap}.note{font-size:${style.font.note}px}table{width:100%;border-collapse:collapse;table-layout:fixed;background:${style.surface}}th,td{padding:10px 8px;border-bottom:1px solid ${style.border};text-align:left;vertical-align:middle}thead th{background:${style.header}}.rank{width:${style.column.rank}px}.image{width:${style.column.image}px}.rating{width:${style.column.rating}px}.count{width:${style.column.count}px}.item-image{display:block;width:${style.thumbnail}px;height:${style.thumbnail}px;object-fit:contain;background:${style.image};border-radius:6px}.placeholder{display:grid;place-items:center;color:${style.placeholder}}.tier{display:grid;grid-template-columns:${style.column.tier}px minmax(0,1fr);border:1px solid ${style.border};background:white}.tier+.tier{border-top:0}.tier h3{margin:0;padding:16px 4px;text-align:center;display:grid;place-items:center;font-size:${style.font.heading}px}.tier-items{margin:0;padding:12px;list-style:none;display:grid;grid-template-columns:repeat(auto-fill,minmax(115px,1fr));gap:12px}.tier-items li{display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;min-width:0}.tier-empty{padding:12px}.empty{padding:20px;background:white}@media(max-width:600px){main{padding:16px}.rank{width:40px}.image{width:52px}.rating{width:54px}.count{width:52px}th,td{padding:6px 4px;font-size:12px}.item-image{width:${style.compactThumbnail}px;height:${style.compactThumbnail}px}}@media print{body{background:white}main{max-width:none;padding:0}thead{display:table-header-group}.tier-items li{break-inside:avoid}img{break-inside:avoid}}
</style>
</head>
<body><main><header><h1>${e(report.title)}</h1><p class="summary">${e(t("{count} 項目 · {comparisons} 回の比較", { count: report.itemCount, comparisons: report.comparisonCount }))}</p>${tags}<p class="summary">${e(t("表示: {count} 項目", { count: report.matchingCount }))}</p></header>${content}<p class="note">${e(t("評価と「順位ほぼ確定」の判定は、タグの表示に関係なくリスト全体で行います。"))}</p></main></body>
</html>`;
}

export async function reportPdf(report: Report): Promise<Uint8Array> {
  const { renderPdf } = await import("./report-pdf.js");
  return renderPdf(report);
}
