/**
 * 把 Kimi `session/new` 返回的 `configOptions` 转成选项数组（设置页 / 模型工具用）。
 *
 * 设计约束（README §6.9：configOptions 是数据驱动，不硬编码模型）：
 *  - 输入是 Kimi 原始结构 `[{ id, category, currentValue, options: [...] }]`；
 *    option 可能是字符串，也可能是 `{ value, description }`；
 *  - 输出固定为 `{ model: [...], thinking: [...], mode: [...] }`，
 *    每项 `{ value, label }`，label 优先取 name，其次 description，退化到 value 本身；
 *  - 缺 id、options 非数组、结构异常都安静降级为空数组（调用方回退内置常量）。
 *
 * @module @local/dsh-subagent-kimi/config-options
 */

/** Kimi configOptions 的三个已知 id（数据驱动：列表内容来自 Kimi 返回）。 */
const CHOICE_IDS = ['model', 'thinking', 'mode'];

/** 把单个 option 正规成 { value, label }；无法识别时返回 undefined。 */
function normalizeOption(option) {
  if (typeof option === 'string') {
    const value = option.trim();
    return value.length === 0 ? undefined : { value, label: value };
  }
  if (option !== null && typeof option === 'object') {
    const value = typeof option.value === 'string' ? option.value : undefined;
    if (value === undefined || value.length === 0) return undefined;
    // Kimi 的 model/thinking 选项用 name（如 "K3"），mode 选项同时有 name/description；
    // 优先 name，其次 description，最后退回 value。
    const name = typeof option.name === 'string' && option.name.trim().length > 0 ? option.name.trim() : undefined;
    const description = typeof option.description === 'string' && option.description.trim().length > 0
      ? option.description.trim()
      : undefined;
    return { value, label: name ?? description ?? value };
  }
  return undefined;
}

/**
 * configOptions → 选项表。
 * @param raw Kimi `session/new` 的 configOptions（任意输入都安全）
 * @returns {{ model: Array<{value:string,label:string}>, thinking: Array, mode: Array }}
 */
export function configOptionsToChoices(raw) {
  const empty = { model: [], thinking: [], mode: [] };
  if (!Array.isArray(raw)) return empty;
  const result = { ...empty };
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id : undefined;
    if (id === undefined || !CHOICE_IDS.includes(id)) continue;
    if (!Array.isArray(item.options)) continue;
    result[id] = item.options
      .map(normalizeOption)
      .filter((option) => option !== undefined);
  }
  return result;
}

/**
 * 当前已保存的值不在选项列表里时补一项（值本身作 label），
 * 避免设置页选中一个“看不见的模型”。返回新数组；空值/已存在时原样返回。
 * @param choices Array<{value:string,label:string}>
 * @param current string | undefined
 */
export function ensureCurrentChoice(choices, current) {
  if (!Array.isArray(choices)) return [];
  if (typeof current !== 'string' || current.trim().length === 0) return choices;
  if (choices.some((option) => option?.value === current)) return choices;
  return [...choices, { value: current, label: current }];
}
