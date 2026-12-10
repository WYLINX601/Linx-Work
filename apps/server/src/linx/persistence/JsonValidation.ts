/** Check source tokens after JSON.parse has validated syntax, before its last-key-wins result is used. */
export const invalidJsonToken = (text: string): string | null => {
  const objects: Set<string>[] = [];
  for (const [token, quoted, keySeparator] of text.matchAll(
    /("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g,
  )) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (quoted !== undefined) {
      const string = JSON.parse(quoted) as string;
      if (!string.isWellFormed()) return "JSON strings must not contain unpaired surrogates";
      if (keySeparator !== undefined) {
        const keys = objects.at(-1);
        if (keys?.has(string)) return "duplicate JSON object key";
        keys?.add(string);
      }
    }
  }
  return null;
};
