import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TALLY_API_KEY ||= "not-a-real-key";
const { buildBlocks, TOOLS } = await import("./index.js");

test("a question becomes a title block followed by its input", () => {
  const blocks = buildBlocks("Feedback", [{ type: "email", label: "Your email", required: true }]);
  assert.deepEqual(blocks.map((b) => b.type), ["FORM_TITLE", "TITLE", "INPUT_EMAIL"]);
  assert.equal(blocks[2].payload.isRequired, true);
});

test("options share one group and mark the first and last", () => {
  const options = buildBlocks("Lunch", [{ type: "dropdown", options: ["Soup", "Salad", "Rice"] }]).slice(1);
  assert.equal(new Set(options.map((b) => b.groupUuid)).size, 1);
  assert.deepEqual(options.map((b) => [b.payload.isFirst, b.payload.isLast]), [[true, false], [false, false], [false, true]]);
});

test("unknown types and empty option lists are refused", () => {
  assert.throws(() => buildBlocks("X", [{ type: "hologram" }]));
  assert.throws(() => buildBlocks("X", [{ type: "dropdown", label: "Empty" }]));
});

test("every tool has a description and an input schema", () => {
  for (const tool of TOOLS) assert.ok(tool.description && tool.inputSchema.type === "object", tool.name);
});
