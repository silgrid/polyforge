export function rangeText(page: number, shown: number, perPage: number, total?: string) {
  if (!shown) return total === undefined ? '' : `共 ${total} 条`;
  const first = page * perPage + 1;
  return `第 ${first}–${first + shown - 1} 条${total === undefined ? '' : `，共 ${total} 条`}`;
}
