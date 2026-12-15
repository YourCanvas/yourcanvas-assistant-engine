import { DRIVERS, type Harness } from "./driver.ts";
import type { Provider } from "./providers/provider.ts";
import { record } from "./providers/values.ts";
import type { Settings } from "./settings.ts";

export const vendorToolsAllowed = (harness: Harness, settings: Settings | undefined): string[] => DRIVERS[harness].vendorTools(settings);

export function refusedVendorTool(provider: Provider, body: unknown, allowed: readonly string[]): string | undefined {
  const call = record(body);
  if (!call) return undefined;
  const { tools } = provider;
  const ok = (kind: unknown) => tools.own.has(kind as string | undefined) || (typeof kind === "string" && allowed.includes(kind));
  // A field that asks for a vendor tool by being there, such as Claude's MCP connector or OpenRouter's plugins: a list
  // that is not empty, or any other value (OpenRouter's web_search_options).
  for (const field of tools.fields ?? []) {
    const value = call[field];
    const asks = Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
    if (asks && !allowed.includes(field)) return field;
  }
  const look = (list: unknown): string | undefined => {
    if (!Array.isArray(list)) return undefined;
    for (const tool of list) {
      const t = record(tool);
      if (!t) continue;
      if (tools.nested !== undefined && t.type === tools.nested) {
        const inner = look(t.tools);
        if (inner) return inner;
        continue;
      }
      if (!ok(t.type)) return String(t.type);
    }
    return undefined;
  };
  for (const list of tools.lists(call)) {
    const refused = look(list);
    if (refused) return refused;
  }
  return undefined;
}

const inline = (value: unknown) => typeof value === "string" && (/^data:/i.test(value) || /^[A-Za-z0-9+/=_\-\s]+$/.test(value));
const fileInline = (file: Record<string, unknown> | undefined) => file !== undefined && file.file_id === undefined && file.file_url === undefined && inline(file.file_data);
const sourceInline = (part: Record<string, unknown>) => {
  const source = record(part.source);
  return source?.type === "base64" ? inline(source.data) : source?.type === "text" || source?.type === "content";
};

/** Media a call may carry only inline: by an address or a vendor's stored file the vendor would fetch it itself. */
const MEDIA = new Map<string, (part: Record<string, unknown>) => boolean>([
  ["image", sourceInline],
  ["document", sourceInline],
  ["container_upload", () => false],
  ["image_url", (part) => inline(record(part.image_url)?.url ?? part.image_url)],
  ["video_url", (part) => inline(record(part.video_url)?.url ?? part.video_url)],
  ["input_image", (part) => part.file_id === undefined && inline(part.image_url)],
  ["input_file", fileInline],
  ["file", (part) => fileInline(record(part.file))],
]);

const TOOL_USES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

export function refusedMedia(body: unknown): string | undefined {
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
      continue;
    }
    const part = record(value);
    if (!part) continue;
    const type = typeof part.type === "string" ? part.type : undefined;
    const passes = type === undefined ? undefined : MEDIA.get(type);
    if (passes && !passes(part)) return type;
    for (const [key, child] of Object.entries(part)) {
      if (key === "tools" || (key === "input" && type !== undefined && TOOL_USES.has(type))) continue;
      stack.push(child);
    }
  }
  return undefined;
}
