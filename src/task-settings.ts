import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { resolveSettings, settingOf, settingsTaken, settingValueWrong, type TaskSetting } from "@yourcanvas/protocol/widget/settings";
import { stepWords, unfitInput, type Catalog } from "@yourcanvas/protocol/widget/steps";
import { isEachSetting, isListStep, referencesIn, type Task } from "@yourcanvas/protocol/widget/tasks";

export function settingsWith(task: Task, values: Record<string, unknown>): Record<string, TaskSetting> {
  const own = task.settings ?? {};
  const out = { ...own };
  for (const [id, value] of Object.entries(values)) {
    const setting = settingOf(own, id);
    if (!setting) throw new Invalid(`The task ${JSON.stringify(task.name)} has no setting ${JSON.stringify(id)}.`);
    const wrong = settingValueWrong(setting, value);
    if (wrong) throw new Invalid(`The setting ${JSON.stringify(setting.label)} ${wrong}.`);
    out[id] = { ...setting, value: value as TaskSetting["value"] };
  }
  return out;
}

function withText(input: unknown, text: string): unknown {
  if (referencesIn(input).length === 0) return input;
  if (referencesIn(input)[0]!.at === "") return text;
  if (Array.isArray(input)) return input.map((v) => withText(v, text));
  return Object.fromEntries(Object.entries(input as object).map(([k, v]) => [k, withText(v, text)]));
}

export function inputsUnfit(task: Task, catalog: Catalog): string | undefined {
  if (!("steps" in task.what)) return undefined;
  const steps = task.what.steps;
  const resolved = resolveSettings(steps, task.settings);
  for (const [i, step] of resolved.entries()) {
    if (isListStep(step) || settingsTaken([steps[i]]).length === 0) continue;
    if (step.each && isEachSetting(step.each) && referencesIn(step.input).every(({ ref }) => "$item" in ref)) {
      for (const text of (step.each.values ?? []).slice(0, step.each.limit)) {
        const unfit = unfitInput(catalog.operation(step.account, step.operation), withText(step.input, text));
        if (unfit) return `The step ${JSON.stringify(step.id)} (${stepWords(catalog, step)}) would not run with ${JSON.stringify(text)}: ${unfit}.`;
      }
      continue;
    }
    if (step.each || referencesIn(step.input).length > 0) continue;
    const unfit = unfitInput(catalog.operation(step.account, step.operation), step.input);
    if (unfit) return `The step ${JSON.stringify(step.id)} (${stepWords(catalog, step)}) would not run with these settings: ${unfit}.`;
  }
  return undefined;
}
