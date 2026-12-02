const MAX_ACCOUNT_ID = 0xFFFFFFFF;

function decodePairs(base64, pairCount) {
  const bytes = decode(base64);
  if (!Number.isSafeInteger(pairCount) || pairCount < 1 || pairCount > bytes.length) {
    throw new Error("The embedded pair count is invalid.");
  }

  let offset = 0;
  function readVarint() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 28 && byte > 15)) {
        throw new Error("The embedded follow list is invalid.");
      }
      value |= (byte & 127) << shift;
      if (byte < 128) return value >>> 0;
    }
  }

  const ids = new Uint32Array(pairCount * 2);
  let index = 0;
  let source = 0;
  while (index < ids.length) {
    const delta = readVarint();
    source += delta;
    const count = readVarint();
    if (source > MAX_ACCOUNT_ID || (index && !delta) || !count || count > (ids.length - index) / 2) {
      throw new Error("The embedded follow list has an invalid source group.");
    }
    let target = source;
    for (let i = 0; i < count; i++) {
      const delta = readVarint();
      target += delta;
      if (!delta || target > MAX_ACCOUNT_ID) {
        throw new Error("The embedded follow list has an invalid target.");
      }
      ids[index++] = source;
      ids[index++] = target;
    }
  }
  if (offset !== bytes.length) throw new Error("The embedded follow list has unexpected trailing data.");
  return ids;
}

function readCsvField(field) {
  const text = field.trim();
  return text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

function importCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const fields = lines[0].split(",").map(readCsvField);
  if (fields.length !== 2 || fields[0] !== "node_id_a" || fields[1] !== "node_id_b") {
    throw new Error("Expected node_id_a,node_id_b CSV columns.");
  }
  const pairs = [];
  for (let line = 1; line < lines.length; line++) {
    if (!lines[line].trim()) continue;
    const fields = lines[line].split(",").map(field => readCsvField(field).trim());
    if (fields.length !== 2 || fields.some(field => !/^\+?\d+$/.test(field))) {
      throw new Error(`Invalid account pair on line ${line + 1}.`);
    }
    const a = Number(fields[0]);
    const b = Number(fields[1]);
    if (a === b || a > MAX_ACCOUNT_ID || b > MAX_ACCOUNT_ID) {
      throw new Error(`Invalid account pair on line ${line + 1}.`);
    }
    pairs.push(a < b ? [a, b] : [b, a]);
  }
  if (!pairs.length) throw new Error("The CSV must contain at least one pair.");
  pairs.sort(([a, b], [c, d]) => a - c || b - d);
  let count = 0;
  for (const pair of pairs) {
    const previous = pairs[count - 1];
    if (pair[0] !== previous?.[0] || pair[1] !== previous?.[1]) pairs[count++] = pair;
  }
  pairs.length = count;
  return encodeDataset(pairs);
}

function encodeDataset(pairs) {
  const bytes = [];
  const ids = new Uint32Array(pairs.length * 2);
  function writeVarint(value) {
    while (value >= 128) {
      bytes.push((value & 127) | 128);
      value >>>= 7;
    }
    bytes.push(value);
  }

  let first = 0;
  let previousSource = 0;
  let demo = { ego: pairs[0][0], gateway: pairs[0][1] };
  while (first < pairs.length) {
    const source = pairs[first][0];
    let end = first + 1;
    while (end < pairs.length && pairs[end][0] === source) end++;
    writeVarint(source - previousSource);
    writeVarint(end - first);
    let previousTarget = source;
    for (let i = first; i < end; i++) {
      const target = pairs[i][1];
      writeVarint(target - previousTarget);
      ids[i * 2] = source;
      ids[i * 2 + 1] = target;
      if (source === 1 && target === 11992) demo = { ego: source, gateway: target };
      previousTarget = target;
    }
    previousSource = source;
    first = end;
  }

  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.slice(offset, offset + 32768));
  }
  return { ids, pairs: btoa(binary), pairCount: pairs.length, defaultEgo: pairs[0][0], demo };
}
