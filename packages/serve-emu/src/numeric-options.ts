/** Read only declared numeric options. Null and undefined both select the default. */
export function numericOptions<Key extends string>(
  defaults: Record<Key, number>,
  options: Partial<Record<NoInfer<Key>, number>>,
  validate?: (value: number, name: NoInfer<Key>) => void,
): Record<Key, number> {
  const result = { ...defaults };
  for (const name of Object.keys(defaults) as Key[]) {
    const value = options[name] ?? defaults[name];
    validate?.(value, name);
    result[name] = value;
  }
  return result;
}
