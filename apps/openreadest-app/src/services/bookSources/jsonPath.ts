type Segment = string | number;

/**
 * 只支持安全子集：`$` 前缀、点号键、`[n]` 数字下标、`['key']` / `["key"]`。
 * 不支持过滤器、通配符与递归下降——provider 配置来自用户输入，绝不能走 eval。
 */
const parseSegments = (path: string): Segment[] | null => {
  let rest = path.trim();
  if (!rest || rest === '$') return [];
  if (rest.startsWith('$')) rest = rest.slice(1);
  if (rest.startsWith('.')) rest = rest.slice(1);

  const segments: Segment[] = [];
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === '.') {
      i += 1;
      continue;
    }
    if (rest[i] === '[') {
      const end = rest.indexOf(']', i);
      if (end === -1) return null;
      const raw = rest.slice(i + 1, end).trim();
      if (
        (raw.startsWith("'") && raw.endsWith("'")) ||
        (raw.startsWith('"') && raw.endsWith('"'))
      ) {
        segments.push(raw.slice(1, -1));
      } else if (/^\d+$/.test(raw)) {
        segments.push(Number(raw));
      } else {
        return null;
      }
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < rest.length && rest[j] !== '.' && rest[j] !== '[') j += 1;
    const key = rest.slice(i, j).trim();
    if (key) segments.push(key);
    i = j;
  }
  return segments;
};

export const getByPath = (value: unknown, path: string): unknown => {
  if (typeof path !== 'string') return undefined;
  const segments = parseSegments(path);
  if (!segments) return undefined;

  let current: unknown = value;
  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return undefined;
      current = current[segment];
    } else {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) {
        return undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
    if (current === undefined) return undefined;
  }
  return current;
};
