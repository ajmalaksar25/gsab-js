import { ValidationError } from "./errors";
import { assertNonNegativeInteger } from "./rows";

const kinds = ["AREA", "BAR", "COLUMN", "COMBO", "LINE", "PIE", "SCATTER", "STEPPED_AREA"] as const;
type Kind = (typeof kinds)[number];
type AnyCase<S extends string> = S extends `${infer First}${infer Rest}`
  ? `${First | Lowercase<First>}${AnyCase<Rest>}`
  : S;

export type ChartKind = AnyCase<Kind>;

export interface ChartOptions<Field extends string = string> {
  x: Field;
  y: Field | readonly Field[];
  kind?: ChartKind;
  title?: string;
  anchorCol?: number;
}

function checkFields(fields: readonly string[], names: readonly string[]) {
  for (const name of fields) {
    if (!names.includes(name)) {
      throw new ValidationError(`Unknown field '${name}'. Fields: ${names.join(", ")}.`);
    }
  }
}

interface PreparedChart {
  kind: Kind;
  x: string;
  fields: readonly string[];
  title?: string;
  anchorCol?: number;
}

export function prepareChart(options: ChartOptions, schemaFields?: readonly string[]): PreparedChart {
  const { x, y, title, anchorCol } = options;
  const kind = (options.kind ?? "COLUMN").toUpperCase() as Kind;
  if (!kinds.includes(kind)) {
    throw new ValidationError(`Unknown chart kind '${kind}'. Use one of: ${kinds.join(", ")}.`);
  }
  const fields = typeof y === "string" ? [y] : y;
  if (!fields?.length) throw new ValidationError("chart() needs at least one y field to plot.");
  if (kind === "PIE" && fields.length > 1) throw new ValidationError("PIE charts need exactly one y field.");
  assertNonNegativeInteger(anchorCol, "anchorCol");
  if (schemaFields) checkFields([x, ...fields], schemaFields);
  return { kind, x, fields, title, anchorCol };
}

export function chartRequest(
  { kind, x, fields, title, anchorCol }: PreparedChart,
  sheetId: number,
  tab: string,
  { headers, rows, usedColumns }: { headers: string[]; rows: { rowIndex: number }[]; usedColumns: number },
): object {
  const endRowIndex = rows.at(-1)?.rowIndex;
  if (!endRowIndex) throw new ValidationError("No data rows to chart — insert records first.");
  checkFields([x, ...fields], headers);
  function data(name: string) {
    const col = headers.indexOf(name);
    return { sourceRange: { sources: [{
      sheetId, startRowIndex: 0, endRowIndex, startColumnIndex: col, endColumnIndex: col + 1,
    }] } };
  }
  const domain = data(x);
  const spec = kind === "PIE"
    ? { pieChart: { legendPosition: "RIGHT_LEGEND", domain, series: data(fields[0]) } }
    : {
        basicChart: {
          chartType: kind,
          legendPosition: "BOTTOM_LEGEND",
          headerCount: 1,
          domains: [{ domain }],
          series: fields.map((name) => ({ series: data(name), targetAxis: kind === "BAR" ? "BOTTOM_AXIS" : "LEFT_AXIS" })),
        },
      };
  const anchorCell = { sheetId, rowIndex: 0, columnIndex: anchorCol ?? usedColumns + 1 };
  return { addChart: { chart: {
    spec: { title: title || tab, ...spec },
    position: { overlayPosition: { anchorCell } },
  } } };
}
