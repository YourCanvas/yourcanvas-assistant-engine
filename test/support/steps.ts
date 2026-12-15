import { writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { testEngine } from "./engine.ts";
import { account, MAIL, OTHER, read, REDDIT } from "./task.ts";

export const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
export const list = (item: Record<string, unknown>) => ({ type: "array", items: object(item) });

export const OPERATIONS = [
  { ...read("reddit", "feed.list", [REDDIT]), title: "List the feed", output: object({ posts: list({ id: { type: "string" }, title: { type: "string" }, comments: { type: "integer" } }) }) },
  { ...read("reddit", "comments.list", [REDDIT]), title: "List a post's comments", input: object({ post: { type: "string" } }, ["post"]) },
  { ...read("webmail", "inbox.list", [MAIL]), title: "List inbox", output: object({ items: list({ id: { type: "string" }, from: { type: "string" }, subject: { type: "string" }, unread: { type: "boolean" } }) }) },
  { ...read("webmail", "mail.open", [MAIL]), title: "Open a mail", input: object({ id: { type: "string" } }, ["id"]) },
  { ...read("x", "profile.get", [OTHER]), title: "Show a profile", input: object({ handle: { type: "string" }, count: { type: "integer" } }, ["handle"]) },
];

export const POSTS = [
  { id: "p1", title: "Weer", comments: 4 },
  { id: "p2", title: "Treinen", comments: 40 },
  { id: "p3", title: "Kaas", comments: 1 },
  { id: "p4", title: "Verkiezingen", comments: 120 },
  { id: "p5", title: "Fietsen", comments: 12 },
];
export const INBOX = [
  { id: "m1", from: "bank@example.org", subject: "SUBJECT-bank", unread: true },
  { id: "m2", from: "oma@example.org", subject: "SUBJECT-oma", unread: false },
  { id: "m3", from: "werk@example.org", subject: "SUBJECT-werk", unread: true },
];

export const FEED = { id: "feed", account: REDDIT, operation: "feed.list", input: { subreddit: "nederland" } };
export const BUSIEST = {
  id: "comments", account: REDDIT, operation: "comments.list", input: { post: { $item: "id" } },
  each: { $from: "feed", items: "posts", limit: 3, orderBy: { field: "comments", dir: "desc" } },
};
export const busiest = { name: "busiest", kind: "fixed run", what: { steps: [FEED, BUSIEST] }, accounts: [REDDIT], when: "by hand" };
export const unread = {
  name: "unread", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }, { id: "open", account: MAIL, operation: "mail.open", input: { id: { $item: "id" } }, each: { $from: "inbox", items: "items", limit: 10, where: { field: "unread", equals: true } } }] },
};

export async function withSteps(t: TestContext, options?: Parameters<typeof testEngine>[1]) {
  const e = await testEngine(t, options);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"), account(OTHER, "x", "@other"));
  ce.operations.push(...structuredClone(OPERATIONS));
  const answers: Record<string, (input: any) => unknown> = {
    "feed.list": () => ({ posts: POSTS }),
    "comments.list": ({ post }) => ({ post, comments: [`CONTENT-comment on ${post}`] }),
    "inbox.list": () => ({ items: INBOX }),
    "mail.open": ({ id }) => ({ id, from: INBOX.find((m) => m.id === id)?.from, body: `CONTENT-body of ${id}` }),
    "profile.get": ({ handle }) => ({ handle, bio: "CONTENT-bio" }),
  };
  ce.answerRead = ({ operation, input }) => ({ outcome: "verified", output: answers[operation](input) });
  await e.listed();
  const save = (task: object) => {
    const file = path.join(e.home, "task.json");
    writeFileSync(file, JSON.stringify(task));
    return e.command("task", "add", file);
  };
  const reads = () => ce.mcpCalls.filter((c) => c.tool === "run_read").map((c) => [c.arguments.operation, c.arguments.input]);
  const result = async (name: string) => {
    const [, markdown, ...json] = (await e.command("result", name)).output.split("\n\n");
    return { markdown, json: JSON.parse(json.join("\n\n")) };
  };
  return { ...e, save, reads, result };
}
