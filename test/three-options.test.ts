import assert from "node:assert/strict";
import { test } from "node:test";
import { OPTION_EXAMPLE, TILE_GUIDE } from "@yourcanvas/protocol/widget/guide";
import { PROPOSE_TASK } from "../src/engine-tools.ts";
import { NOTHING_TO_FIX } from "../src/preview.ts";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { data } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { MAIL, read } from "./support/task.ts";

const tool = (name: string, args: object = {}) => ({ tool: "assistant-engine", name, arguments: args });
const example = JSON.parse(OPTION_EXAMPLE.replaceAll("<your Gmail account>", MAIL).replaceAll('"inbox.list"', '"newest-mails"'));
const TASK = { name: "waiting", kind: "fixed run", accounts: [MAIL], when: { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" }, what: { steps: example.steps } };
const mail = (from: string, subject: string, receivedAt: string, lastFromMe: boolean) => ({ id: "18c2f0a1b2", from, subject, receivedAt, lastFromMe, picture: null });
const MAILS = { items: [
  mail("Daan Verhoef", "kick-off agenda", "2026-12-03T14:40:00Z", false),
  mail("Newsletter", "This week", "2026-12-02T07:00:00Z", false),
  mail("Eva Lindqvist", "rollout plan", "2026-12-01T09:12:00Z", false),
  mail("Lucía Moreno", "phase 2 scope", "2026-11-30T08:05:00Z", true),
] };

test("asked for an inbox widget, the assistant looks at three options on one read and proposes them: each another job with another main block, each drawn on the data", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: MAILS });
  e.connectionEngine.operations.push(read("webmail", "mail.open", [MAIL]));
  await e.listed();
  data(await e.call("conversation.start", {}));
  e.starter.script = [
    tool("preview_widget", { change: "new", task: TASK, options: example.options }),
    tool("propose_task", { change: "new", task: TASK, options: example.options }),
    { turn: "Three ideas: the people themselves, one number, or bars of how long each waits." },
  ];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Show which clients are waiting on an answer from me." }));
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
  const run = e.starter.runs[0]!;

  assert.ok(run.files["/project/AGENTS.md"].includes("## Three options that really differ"));
  assert.ok(TILE_GUIDE.includes("Never one tree in three styles"));
  assert.match((PROPOSE_TASK.inputSchema.properties.options as { description: string }).description, /three widgets on the one read, each a different job with a different main block/);
  assert.match((PROPOSE_TASK.inputSchema.properties.tile as { description: string }).description, /repeat: Its item once per item of a list/, "the blocks are in the schema, not only the guide");

  const [looked, proposed] = toolResults(run).map((r) => JSON.parse(r.text));
  assert.deepEqual(looked.tiles.map((x: any) => [x.option, x.size]), [[0, "wide"], [1, "small"], [2, "square"]]);
  assert.equal(e.connectionEngine.renders[0].drawings.length, 6);
  assert.deepEqual(looked.tiles.map((x: any) => x.data), [[NOTHING_TO_FIX], [NOTHING_TO_FIX], [NOTHING_TO_FIX]], "the read gives every field the options bind");
  assert.equal(proposed.proposal, 1);

  const tried = data(await e.call("proposal.run", { id: 1 }));
  const [people, figure, timeline] = tried.options.map((o: any) => o.view);
  assert.equal(people.type, "repeat");
  assert.deepEqual(people.items.map((i: any) => i.block.children[1].children[0].parts[0].value.value), ["Eva Lindqvist", "Newsletter", "Daan Verhoef"]);
  assert.deepEqual(figure.children[0].parts, [{ value: { as: "number", value: 3 } }]);
  assert.equal(timeline.type, "timeline");
  const why = data(await e.call("proposal.list")).proposals[0].options.map((o: any) => o.why);
  assert.equal(new Set(why).size, 3);
});
