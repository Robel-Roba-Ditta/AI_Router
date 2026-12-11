/**
 * Minimal strict YAML subset parser tailored for Copperline's routing-policy.yaml.
 * Zero external dependencies so `pi install ./plugin` and offline Docker runs require no npm fetch.
 */

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    return Number(s);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  return s;
}

interface TokenLine {
  indent: number;
  text: string;
  lineNo: number;
}

export function parseSimpleYaml(source: string): Record<string, unknown> {
  const rawLines = source.split(/\r?\n/);
  const lines: TokenLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripComment(rawLines[i]).replace(/\s+$/, "");
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim(), lineNo: i + 1 });
  }

  let idx = 0;

  function parseBlock(expectedMinIndent: number): unknown {
    if (idx >= lines.length) return {};
    const first = lines[idx];
    if (first.text.startsWith("- ")) {
      return parseArray(first.indent);
    }
    return parseObject(first.indent, expectedMinIndent);
  }

  function parseArray(arrayIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (idx < lines.length && lines[idx].indent === arrayIndent && lines[idx].text.startsWith("- ")) {
      const cur = lines[idx];
      const afterDash = cur.text.slice(2).trim();
      idx++;
      if (!afterDash) {
        if (idx < lines.length && lines[idx].indent > arrayIndent) {
          arr.push(parseBlock(arrayIndent + 1));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colonPos = findUnquotedColon(afterDash);
      if (colonPos !== -1) {
        const key = afterDash.slice(0, colonPos).trim();
        const rest = afterDash.slice(colonPos + 1).trim();
        const obj: Record<string, unknown> = {};
        if (rest) {
          obj[key] = parseScalar(rest);
        } else if (idx < lines.length && lines[idx].indent > arrayIndent + 1) {
          obj[key] = parseBlock(arrayIndent + 2);
        } else {
          obj[key] = {};
        }
        if (idx < lines.length && lines[idx].indent > arrayIndent && !lines[idx].text.startsWith("- ")) {
          const siblingIndent = lines[idx].indent;
          const more = parseObject(siblingIndent, arrayIndent + 1);
          Object.assign(obj, more);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(afterDash));
      }
    }
    return arr;
  }

  function parseObject(objIndent: number, _minIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length && lines[idx].indent === objIndent) {
      const cur = lines[idx];
      if (cur.text.startsWith("- ")) break;
      const colonPos = findUnquotedColon(cur.text);
      if (colonPos === -1) {
        throw new Error(`Invalid YAML mapping at line ${cur.lineNo}: ${cur.text}`);
      }
      const key = cur.text.slice(0, colonPos).trim();
      const rest = cur.text.slice(colonPos + 1).trim();
      idx++;
      if (rest) {
        obj[key] = parseScalar(rest);
      } else if (idx < lines.length && lines[idx].indent > objIndent) {
        obj[key] = parseBlock(objIndent + 1);
      } else if (idx < lines.length && lines[idx].indent === objIndent && lines[idx].text.startsWith("- ")) {
        obj[key] = parseArray(lines[idx].indent);
      } else {
        obj[key] = {};
      }
    }
    return obj;
  }

  const parsed = parseBlock(0);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Top-level YAML value must be a mapping");
  }
  return parsed as Record<string, unknown>;
}

function findUnquotedColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      if (i + 1 === text.length || /\s/.test(text[i + 1])) {
        return i;
      }
    }
  }
  return -1;
}
