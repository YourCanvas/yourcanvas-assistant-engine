export interface SeenToolCall {
  key: string;
  tool: string;
  arguments: Record<string, unknown>;
  answer: { data: unknown } | { refused: string } | undefined;
  here?: true;
  batch?: true;
}

const list = (message: unknown): any[] => (Array.isArray(message) ? message : [message]);
const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function answerOf(message: Record<string, any>): SeenToolCall["answer"] {
  if (message.error !== undefined) return { refused: String(message.error?.message ?? "") };
  const result = record(message.result);
  const text = (Array.isArray(result.content) ? result.content : []).find((c: any) => c?.type === "text")?.text;
  if (result.isError === true) return { refused: typeof text === "string" ? text : "" };
  if (result.structuredContent !== undefined) return { data: result.structuredContent };
  try {
    return { data: JSON.parse(text) };
  } catch {
    return { data: text };
  }
}

interface ToolCallWatch {
  sent(body: string): string[];
  waiting(key: string): boolean;
  answered(message: unknown): void;
  end(): void;
}

export function watchToolCalls(seen: (call: SeenToolCall) => void): ToolCallWatch {
  const waiting = new Map<string, Omit<SeenToolCall, "answer">>();
  return {
    sent(body) {
      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch {
        return [];
      }
      const keys: string[] = [];
      for (const m of list(message).map(record)) {
        if (m.method !== "tools/call" || m.id === undefined) continue;
        const params = record(m.params);
        keys.push(JSON.stringify(m.id));
        waiting.set(keys.at(-1)!, { key: keys.at(-1)!, tool: String(params.name ?? ""), arguments: record(params.arguments) });
      }
      return keys;
    },
    waiting: (key) => waiting.has(key),
    answered(message) {
      for (const m of list(message).map(record)) {
        const key = JSON.stringify(m.id);
        const call = m.id === undefined ? undefined : waiting.get(key);
        if (!call || (m.result === undefined && m.error === undefined)) continue;
        waiting.delete(key);
        seen({ ...call, answer: answerOf(m) });
      }
    },
    end() {
      for (const call of waiting.values()) seen({ ...call, answer: undefined });
      waiting.clear();
    },
  };
}

const COMPANY = "This call came in one batch with a refused one, and was not passed on.";

export function refusedHere(body: string, refuse: (call: Omit<SeenToolCall, "answer">) => string | undefined): { answer: unknown; seen: SeenToolCall[] } | undefined {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return undefined;
  }
  // Every request, not only tool calls: one of any method by the id of a call on its way would take that call's answer.
  const calls = list(message).map(record).filter((m) => typeof m.method === "string" && m.id !== undefined)
    .map((m) => ({ message: m, call: { key: JSON.stringify(m.id), tool: m.method === "tools/call" ? String(record(m.params).name ?? "") : "", arguments: m.method === "tools/call" ? record(record(m.params).arguments) : {} } }));
  // One id twice in a batch: the answer to one would be taken for the other's. Refused whole.
  const keys = calls.map(({ call }) => call.key);
  const twice = new Set(keys.filter((key, i) => keys.indexOf(key) !== i));
  const refusals = twice.size
    ? calls.map(({ call }) => (twice.has(call.key) ? `This batch carries the id ${call.key} twice: give each call an id of its own.` : COMPANY))
    : calls.map(({ call }) => refuse(call));
  if (refusals.every((r) => r === undefined)) return undefined;
  const why = (m: Record<string, unknown>) => refusals[calls.findIndex((c) => c.message === m)] ?? COMPANY;
  const answers = list(message).map(record).filter((m) => m.id !== undefined && m.method !== undefined)
    .map((m) => ({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: why(m) }], isError: true } }));
  return {
    answer: Array.isArray(message) ? answers : answers[0],
    seen: calls.flatMap(({ message: m, call }, i) => (m.method !== "tools/call" ? [] : [{ ...call, answer: { refused: why(m) }, here: true as const, ...(refusals[i] === undefined ? { batch: true as const } : {}) }])),
  };
}

export function withEngineKeys(body: string, keyOf: (key: string) => string | undefined): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return undefined;
  }
  const asks = list(message).map(record).filter((m) => m.method === "tools/call" && record(m.params).name === "ask_action");
  if (asks.length === 0) return undefined;
  for (const m of asks) {
    const params = record(m.params);
    const { key: _, ...args } = record(params.arguments);
    const key = m.id === undefined ? undefined : keyOf(JSON.stringify(m.id));
    m.params = { ...params, arguments: key === undefined ? args : { ...args, key } };
  }
  return JSON.stringify(message);
}

export function sseMessages(each: (message: unknown) => void): (chunk: string) => void {
  let buffer = "";
  let data: string[] = [];
  return (chunk) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (line === "") {
        if (data.length) {
          try {
            each(JSON.parse(data.join("\n")));
          } catch {
          }
        }
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  };
}
