export function fencedCodeRanges(text) {
  const ranges = [];
  let open;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r\n|[\r\n]|$)/gm)) {
    const [line, marker, info] = match;
    if (open) {
      if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !info.trim()) {
        ranges.push({ ...open, bodyEnd: match.index, end: match.index + line.length });
        open = undefined;
      }
    } else if (marker[0] !== "`" || !info.includes("`")) {
      open = { start: match.index, bodyStart: match.index + line.length, opener: line, marker };
    }
  }
  if (open) ranges.push({ ...open, bodyEnd: text.length, end: text.length });
  return ranges;
}

export function transformMarkdownProse(text, transform) {
  const transformInline = prose => {
    let offset = 0;
    let result = "";
    for (const span of prose.matchAll(/(?<![`\\])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g)) {
      result += transform(prose.slice(offset, span.index)) + span[0];
      offset = span.index + span[0].length;
    }
    return result + transform(prose.slice(offset));
  };
  let offset = 0;
  let result = "";
  for (const range of fencedCodeRanges(text)) {
    result += transformInline(text.slice(offset, range.start)) + text.slice(range.start, range.end);
    offset = range.end;
  }
  return result + transformInline(text.slice(offset));
}
