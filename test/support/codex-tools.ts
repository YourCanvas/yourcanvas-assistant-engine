export function offeredTools(body: any): string[] {
  const tools = [...(body?.tools ?? []), ...(body?.input ?? []).filter((i: any) => i?.type === "additional_tools").flatMap((i: any) => i.tools ?? [])];
  const exec = tools.flatMap((t: any) => t.tools ?? [t]).find((t: any) => t.type === "custom" && t.name === "exec");
  const nested = [...String(exec?.description ?? "").matchAll(/^### `([^`]+)`$/gm)].map((m) => `exec.${m[1]}`);
  return [...tools.flatMap((t: any) => (Array.isArray(t.tools) ? t.tools.map((x: any) => `${t.name}.${x.name}`) : [String(t.name ?? t.type)])), ...nested].sort();
}
