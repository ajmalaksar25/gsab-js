import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessPolicy, connect, defineSchema, PolicyError, ValidationError } from "../src/index.ts";
import { jsonResponse, sheetFor, SID, withSheets } from "./helpers.ts";

const schema = defineSchema({
  name: "sales",
  fields: { month: { type: "string" }, sales: { type: "integer" }, cost: { type: "integer" } },
});
const tabs = [{ sheetId: 42, title: "sales" }, { sheetId: 0, title: "Jan's data" }];
const grid = [["cost", "notes", "month", "sales"], [2, "", "Jan", 5], [], [4, "", "Feb", 6, "extra"]];
const route = (url: string) => url.endsWith(":batchUpdate")
  ? jsonResponse({ replies: [{ addChart: { chart: { chartId: 123 } } }] })
  : undefined;

type Options = Parameters<ReturnType<typeof typedSheet>["chart"]>[0];
function typedSheet(policy: AccessPolicy) {
  return connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" }, policy }).sheet(schema);
}

const invalidOptions: Options[] = [
  // @ts-expect-error unknown x
  { x: "notes", y: "sales" },
  // @ts-expect-error unknown y
  { x: "month", y: ["sales", "notes"] },
  // @ts-expect-error unknown kind
  { x: "month", y: "sales", kind: "bubble" },
];

test("chart uses physical rows and live columns, leaves a gap after unlabeled data and audits success", async () => {
  const events: unknown[] = [];
  const policy = new AccessPolicy({ onActivity: (event) => { events.push(event); } });
  const db = typedSheet(policy);
  await withSheets({ grid, tabs, route }, async (calls) => {
    const id: number = await db.chart({ x: "month", y: ["sales", "cost"], kind: "line", title: "Totals" });
    assert.equal(id, 123);
    assert.deepEqual(events, [{ op: "chart", sheet_id: SID, chart_id: 123, kind: "LINE" }]);
    assert.equal(calls.length, 3);
    const data = (col: number) => ({ sourceRange: { sources: [{
      sheetId: 42, startRowIndex: 0, endRowIndex: 4, startColumnIndex: col, endColumnIndex: col + 1,
    }] } });
    const chart = calls[2].body.requests[0].addChart.chart;
    assert.deepEqual(chart.position.overlayPosition.anchorCell, { sheetId: 42, rowIndex: 0, columnIndex: 6 });
    assert.deepEqual(chart.spec, {
      title: "Totals",
      basicChart: {
        chartType: "LINE", headerCount: 1, legendPosition: "BOTTOM_LEGEND",
        domains: [{ domain: data(2) }],
        series: [{ series: data(3), targetAxis: "LEFT_AXIS" }, { series: data(0), targetAxis: "LEFT_AXIS" }],
      },
    });
  });
});

test("pie uses the linked gid, defaults to the tab title and accepts anchor zero", async () => {
  const db = connect({ url: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`, auth: { getToken: async () => "TOK" } }).sheet();
  await withSheets({ grid, tabs, route }, async (calls) => {
    await db.chart({ x: "month", y: "sales", kind: "pie", anchorCol: 0 });
    assert.equal(calls.length, 3);
    assert.match(decodeURIComponent(calls[1].url), /'Jan''s data'/);
    const chart = calls[2].body.requests[0].addChart.chart;
    assert.deepEqual(chart.position.overlayPosition.anchorCell, { sheetId: 0, rowIndex: 0, columnIndex: 0 });
    assert.equal(chart.spec.title, "Jan's data");
    const pie = chart.spec.pieChart;
    assert.equal(pie.legendPosition, "RIGHT_LEGEND");
    assert.equal(pie.domain.sourceRange.sources[0].sheetId, 0);
    assert.equal(pie.domain.sourceRange.sources[0].startColumnIndex, 2);
    assert.equal(pie.series.sourceRange.sources[0].startColumnIndex, 3);
  });
});

test("basic chart defaults to COLUMN and uses the minor axis for each kind", async () => {
  for (const kind of [undefined, "BAR", "area", "scatter", "combo", "stepped_area"] as const) {
    await withSheets({ grid, tabs, route }, async (calls) => {
      await sheetFor(schema).chart({ x: "month", y: "sales", kind });
      const basic = calls.at(-1)!.body.requests[0].addChart.chart.spec.basicChart;
      assert.equal(basic.chartType, kind?.toUpperCase() ?? "COLUMN");
      assert.equal(basic.series[0].targetAxis, kind === "BAR" ? "BOTTOM_AXIS" : "LEFT_AXIS");
    });
  }
});

test("a combo chart draws the first field as columns and the rest as lines", async () => {
  await withSheets({ grid, tabs, route }, async (calls) => {
    await sheetFor(schema).chart({ x: "month", y: ["sales", "cost"], kind: "combo" });
    const { series } = calls.at(-1)!.body.requests[0].addChart.chart.spec.basicChart;
    assert.deepEqual(series.map((s: { type?: string }) => s.type), ["COLUMN", "LINE"]);
  });
});

test("policy and schema errors prevent all requests", async () => {
  await withSheets({}, async (calls) => {
    const db = sheetFor(schema);
    const options = { x: "month", y: "sales" };
    await assert.rejects(sheetFor(schema, new AccessPolicy({ readOnly: true })).chart(options), PolicyError);
    await assert.rejects(db.chart(invalidOptions[2]), /Unknown chart kind 'BUBBLE'/);
    await assert.rejects(db.chart(invalidOptions[1]), /Unknown field 'notes'/);
    await assert.rejects(db.chart({ ...options, y: [] }), /at least one y/);
    await assert.rejects(db.chart({ ...options, y: ["sales", "cost"], kind: "PIE" }), /exactly one y/);
    await assert.rejects(db.chart(invalidOptions[0]), /Unknown field 'notes'/);
    await assert.rejects(db.chart({ ...options, anchorCol: -1 }), ValidationError);
    assert.equal(calls.length, 0);
  });
});

test("empty data and missing live fields prevent the write", async () => {
  for (const values of [[], [grid[0]], [["month"], ["Jan"]]]) {
    await withSheets({ tabs, grid: values }, async (calls) => {
      await assert.rejects(sheetFor(schema).chart({ x: "month", y: "sales" }),
        values.length > 1 ? /Unknown field 'sales'/ : /No data rows/);
      assert.ok(calls.every((call) => call.method === "GET"));
    });
  }
});

test("an ambiguous addChart failure is neither retried nor audited as success", async () => {
  const events: unknown[] = [];
  const db = sheetFor(schema, new AccessPolicy({ onActivity: (event) => { events.push(event); } }));
  await withSheets({ grid, tabs, route: (url) => url.endsWith(":batchUpdate") ? jsonResponse({}, 503) : undefined }, async (calls) => {
    await assert.rejects(db.chart({ x: "month", y: "sales" }));
    assert.equal(calls.filter((call) => call.method === "POST").length, 1);
    assert.deepEqual(events, []);
  });
});
