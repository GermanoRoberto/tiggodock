const fs = require('fs');
const path = require('path');

function parseCsvLine(line, delimiter = ',') {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function csvToJson(csvText) {
  const lines = csvText.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '[]';
  const delimiter = lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
  const headers = parseCsvLine(lines[0], delimiter);
  const rows = lines.slice(1).map((line) => {
    const values = parseCsvLine(line, delimiter);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h || `col_${idx + 1}`] = values[idx] !== undefined ? values[idx] : '';
    });
    return obj;
  });
  return JSON.stringify(rows, null, 2);
}

function jsonToCsv(jsonText) {
  const parsed = JSON.parse(jsonText);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  if (arr.length === 0) return '';
  const headers = Array.from(
    arr.reduce((set, item) => {
      if (item && typeof item === 'object') {
        Object.keys(item).forEach((k) => set.add(k));
      }
      return set;
    }, new Set())
  );
  const escape = (val) => {
    const s = val === null || val === undefined ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val);
    if (/[",\n;]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const headerLine = headers.map(escape).join(',');
  const bodyLines = arr.map((row) => headers.map((h) => escape(row ? row[h] : '')).join(','));
  return [headerLine, ...bodyLines].join('\n');
}

function jsonToMarkdownTable(jsonText) {
  const parsed = JSON.parse(jsonText);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  if (arr.length === 0) return '';
  const headers = Array.from(
    arr.reduce((set, item) => {
      if (item && typeof item === 'object') {
        Object.keys(item).forEach((k) => set.add(k));
      }
      return set;
    }, new Set())
  );
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const rows = arr.map(
    (r) => `| ${headers.map((h) => String(r?.[h] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`
  );
  return [head, sep, ...rows].join('\n');
}

function buildOutputPath(inputPath, targetExt) {
  const dir = path.dirname(inputPath);
  const base = path.basename(inputPath, path.extname(inputPath));
  const cleanExt = targetExt.replace(/^\./, '').toLowerCase();
  // Never over a file that is already there (the original included)
  let candidate = path.join(dir, `${base}.${cleanExt}`);
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i}).${cleanExt}`);
  return candidate;
}

function convertDataFile(inputPath, targetFormat) {
  const ext = path.extname(inputPath).replace(/^\./, '').toLowerCase();
  const target = targetFormat.replace(/^\./, '').toLowerCase();
  const raw = fs.readFileSync(inputPath, 'utf8');
  let outputContent = raw;

  if (ext === 'csv' && target === 'json') {
    outputContent = csvToJson(raw);
  } else if (ext === 'json' && target === 'csv') {
    outputContent = jsonToCsv(raw);
  } else if (ext === 'json' && target === 'md') {
    outputContent = jsonToMarkdownTable(raw);
  } else if (ext === 'csv' && target === 'md') {
    outputContent = jsonToMarkdownTable(csvToJson(raw));
  } else if (target === 'txt' || target === 'md') {
    outputContent = raw;
  } else {
    throw new Error(`Conversão não suportada: .${ext} -> .${target}`);
  }

  const outPath = buildOutputPath(inputPath, target);
  fs.writeFileSync(outPath, outputContent, 'utf8');
  return { outPath, bytes: Buffer.byteLength(outputContent, 'utf8') };
}

function saveBase64ConvertedFile(inputPath, targetFormat, base64Data) {
  const outPath = buildOutputPath(inputPath, targetFormat);
  const clean = base64Data.replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(clean, 'base64');
  fs.writeFileSync(outPath, buffer);
  return { outPath, bytes: buffer.length };
}

module.exports = {
  csvToJson,
  jsonToCsv,
  jsonToMarkdownTable,
  convertDataFile,
  saveBase64ConvertedFile,
  buildOutputPath
};
