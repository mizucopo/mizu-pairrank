import { getLocale, t } from "./i18n.js";
import pdfMake from "pdfmake/build/pdfmake";
import type {
  Content,
  CustomTableLayout,
  TableCell,
  TDocumentDefinitions,
} from "pdfmake/interfaces";
import { splitGraphemes } from "unicode-segmenter/grapheme";

import emojiDataUrl from "../assets/NotoEmoji.ttf?inline";
import emojiCoverage from "../assets/NotoEmoji.ttf.coverage.txt?raw";
import fontDataUrl from "../assets/NotoSansJP-Regular.otf?inline";
import fontCoverage from "../assets/NotoSansJP-Regular.otf.coverage.txt?raw";
import { rankingHeaders, reportNote, reportStyle as style, tierPalette } from "./report.js";
import type { Report, ReportEntry } from "./report.js";

const fontName = "NotoSansJP";
const fontFile = "NotoSansJP-Regular.otf";
const emojiName = "NotoEmoji";
const emojiFile = "NotoEmoji.ttf";
const fontBase64 = fontDataUrl.slice(fontDataUrl.indexOf(",") + 1);
const emojiBase64 = emojiDataUrl.slice(emojiDataUrl.indexOf(",") + 1);
pdfMake.addVirtualFileSystem({ [fontFile]: fontBase64, [emojiFile]: emojiBase64 });
pdfMake.addFonts({
  [fontName]: { normal: fontFile, bold: fontFile, italics: fontFile, bolditalics: fontFile },
  [emojiName]: { normal: emojiFile, bold: emojiFile, italics: emojiFile, bolditalics: emojiFile },
});

function coverage(text: string): [number, number][] {
  return text
    .trim()
    .split(",")
    .map((range) => {
      const [start, end] = range.split("-");
      return [Number.parseInt(start!, 16), Number.parseInt(end!, 16)];
    });
}

const japaneseRanges = coverage(fontCoverage);
const emojiRanges = coverage(emojiCoverage);

function covered(code: number, ranges: readonly [number, number][]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const [start, end] = ranges[middle]!;
    if (code < start) high = middle - 1;
    else if (code > end) low = middle + 1;
    else return true;
  }
  return false;
}

type TextRun = {
  text: string;
  font: string;
  wordBreak: "normal" | "break-all";
  noWrap: boolean;
  noNewLine?: false;
};

function textRuns(text: string): TextRun[] {
  const runs: TextRun[] = [];
  for (const segment of splitGraphemes(text)) {
    const points = Array.from(segment, (character) => character.codePointAt(0)!);
    const layoutControl = (code: number): boolean => [9, 10, 13].includes(code);
    const emojiControl = (code: number): boolean => [0x200d, 0xfe0e, 0xfe0f].includes(code);
    let font: string;
    if (points.every((code) => layoutControl(code) || covered(code, japaneseRanges))) {
      font = fontName;
    } else if (points.every((code) => emojiControl(code) || covered(code, emojiRanges))) {
      font = emojiName;
    } else {
      throw new Error(
        t("PDFで表示できない文字があります: {character}。HTML形式でエクスポートしてください。", {
          character: segment,
        }),
      );
    }
    // pdfmake 0.3.16 breaks by code point. Keep multi-code-point graphemes
    // intact, but allow a break after each one. TextBreaker copies this
    // internal flag from the inline after computing breaks across fragments.
    if (points.length > 1 && segment !== "\r\n") {
      runs.push({ text: segment, font, wordBreak: "normal", noWrap: true, noNewLine: false });
      continue;
    }
    const wordBreak = segment === "\r\n" ? "normal" : "break-all";
    const last = runs[runs.length - 1];
    if (last?.font === font && !last.noWrap && last.wordBreak === wordBreak) {
      last.text += segment;
    } else {
      runs.push({ text: segment, font, wordBreak, noWrap: false });
    }
  }
  return runs;
}

const pt = (pixels: number) => pixels * 0.75;

const rankingLayout: CustomTableLayout = {
  vLineWidth: () => 0,
  hLineWidth: (line) => (line === 0 ? 0 : pt(1)),
  hLineColor: () => style.border,
  fillColor: () => style.surface,
  paddingLeft: () => pt(8),
  paddingRight: () => pt(8),
  paddingTop: () => pt(6),
  paddingBottom: () => pt(6),
};

// A fixed square cell centers both portrait and landscape PNGs without cropping.
// Empty slots occupy the same area, keeping every caption on the same baseline.
function image(entry: ReportEntry, view: Report["view"]): Content {
  // Use the compact HTML thumbnail size for dense A4 rankings.
  const size = pt(view === "ranking" ? style.compactThumbnail : style.thumbnail);
  return {
    tableAlignment: view === "ranking" ? "left" : "center",
    table: {
      widths: [size],
      heights: size,
      body: [
        [
          {
            ...(entry.image
              ? { image: entry.image, fit: [size, size] as [number, number] }
              : { text: "—", color: style.placeholder }),
            alignment: "center",
            verticalAlignment: "middle",
            fillColor: style.image,
          },
        ],
      ],
    },
    layout: {
      vLineWidth: () => 0,
      hLineWidth: () => 0,
      paddingLeft: () => 0,
      paddingRight: () => 0,
      paddingTop: () => 0,
      paddingBottom: () => 0,
    },
  };
}

function ranking(report: Report): Content {
  // CSS widths include horizontal padding. Allow the longer English header to fit A4.
  const { rank, image: picture, rating, count } = style.column;
  const width = (pixels: number) => pt(pixels - 16);
  return {
    table: {
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      widths: [
        width(rank),
        width(picture),
        "*",
        width(rating),
        width(rating),
        width(getLocale() === "en" ? 110 : count),
      ],
      body: [
        rankingHeaders().map((text) => ({ text, fillColor: style.header })),
        ...report.entries.map((entry): TableCell[] => [
          { text: String(entry.rank), verticalAlignment: "middle" },
          { stack: [image(entry, "ranking")], verticalAlignment: "middle" },
          { text: textRuns(entry.name), verticalAlignment: "middle" },
          { text: entry.mu.toFixed(2), verticalAlignment: "middle" },
          { text: entry.sigma.toFixed(2), verticalAlignment: "middle" },
          { text: t("{count} 回", { count: entry.comparisonCount }), verticalAlignment: "middle" },
        ]),
      ],
    },
    layout: rankingLayout,
  };
}

function tiers(report: Report): Content[] {
  const cardsPerRow = 4;
  return report.tiers.map(({ label, entries }): Content => {
    const palette = tierPalette[label];
    // Offset the repeating label into the colored band so it appears once
    // per page, even if a single long caption continues on the following page.
    const body: TableCell[][] = [
      [
        {
          text: label,
          fontSize: pt(style.font.heading),
          alignment: "center",
          color: palette.color,
          relativePosition: { x: 0, y: entries.length ? 24 : 11 },
        },
        {},
        {},
        {},
        {},
      ],
    ];
    if (!entries.length) {
      body.push([
        {},
        { text: t("項目なし"), colSpan: cardsPerRow, color: style.muted, margin: [4, 4] },
        {},
        {},
        {},
      ]);
    }
    for (let offset = 0; offset < entries.length; offset += cardsPerRow) {
      const cards: TableCell[] = entries.slice(offset, offset + cardsPerRow).map((entry) => ({
        stack: [image(entry, "tier"), { text: textRuns(entry.name), margin: [0, pt(6), 0, 0] }],
        alignment: "center",
      }));
      while (cards.length < cardsPerRow) cards.push({});
      body.push([{}, ...cards]);
    }
    return {
      table: {
        headerRows: 1,
        keepWithHeaderRows: 1,
        dontBreakRows: true,
        widths: [pt(style.column.tier), "*", "*", "*", "*"],
        body,
      },
      layout: {
        vLineWidth: () => 0,
        hLineColor: () => style.border,
        hLineWidth: (line) => (line === body.length ? pt(1) : 0),
        fillColor: (_row, _node, column) => (column === 0 ? palette.background : style.surface),
        paddingLeft: (column) => (column ? pt(6) : 0),
        paddingRight: (column) => (column ? pt(6) : 0),
        paddingTop: (row) => (row > 1 ? pt(12) : 0),
        paddingBottom: (row) => (row ? pt(16) : 0),
      },
    };
  });
}

export async function renderPdf(report: Report): Promise<Uint8Array> {
  const content: Content[] = [
    { text: textRuns(report.title), fontSize: pt(style.font.title), margin: [0, 0, 0, pt(8)] },
    {
      text: t("{count} 項目 · {comparisons} 回の比較", {
        count: report.itemCount,
        comparisons: report.comparisonCount,
      }),
      color: style.muted,
    },
  ];
  if (report.selectedTagNames.length) {
    content.push({
      text: textRuns(
        t("選択したタグ: {tags}（すべて一致）", { tags: report.selectedTagNames.join(" / ") }),
      ),
      color: style.muted,
      margin: [0, 4, 0, 0],
    });
  }
  content.push({
    text: t("表示: {count} 項目", { count: report.matchingCount }),
    margin: [0, 4, 0, 0],
    color: style.muted,
  });
  content.push({
    text: t(report.view === "ranking" ? "あなたのランキング" : "あなたの Tier 表"),
    style: "heading",
  });
  if (report.matchingCount) {
    content.push(report.view === "ranking" ? ranking(report) : tiers(report));
    content.push({ text: reportNote(report.view), style: "note" });
  } else {
    content.push({
      text: report.selectedTagNames.length
        ? t("選択したタグをすべて持つ項目はありません。")
        : t("項目はありません。"),
      margin: [0, 12, 0, 12],
    });
  }
  content.push({
    text: t("評価と「順位ほぼ確定」の判定は、タグの表示に関係なくリスト全体で行います。"),
    style: "note",
  });
  const definition: TDocumentDefinitions = {
    info: {
      title: `${report.title} — ${report.view === "ranking" ? t("ランキング") : t("Tier 表")}`,
    },
    pageSize: "A4",
    pageMargins: [36, 32, 36, 44],
    background: (_, { width, height }) => ({
      canvas: [{ type: "rect", x: 0, y: 0, w: width, h: height, color: style.page, lineWidth: 0 }],
    }),
    defaultStyle: { font: fontName, fontSize: pt(style.font.body), color: style.text },
    styles: {
      heading: { fontSize: pt(style.font.heading), margin: [0, pt(18), 0, pt(10)] },
      note: { fontSize: pt(style.font.note), color: style.muted, margin: [0, 10, 0, 0] },
    },
    content,
    footer: (page, pages) => ({
      text: `${page} / ${pages}`,
      alignment: "center",
      color: style.muted,
      fontSize: 8,
      margin: [0, 10, 0, 0],
    }),
  };
  return new Uint8Array(await pdfMake.createPdf(definition).getBuffer());
}
