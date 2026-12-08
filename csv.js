// Tolerant CSV / TSV parsing (CLAUDE.md section 7 hardening).
// - detects the delimiter (comma, tab or semicolon) from the header line
// - handles \r\n, \n and \r line endings and an optional UTF-8 BOM
// - supports quoted fields ("Smith, Jr." and "" escapes)
// - trims every field and drops rows whose fields are all empty (e.g. ",,,,")
(function () {
  'use strict';

  function detectDelimiter(firstLine) {
    const counts = {
      ',': (firstLine.match(/,/g) || []).length,
      '\t': (firstLine.match(/\t/g) || []).length,
      ';': (firstLine.match(/;/g) || []).length
    };
    let best = ',';
    for (const d of ['\t', ';']) if (counts[d] > counts[best]) best = d;
    return best;
  }

  /** Returns [{ line, fields: [...] }], with line = 1-based line number where the row starts. */
  function parse(text) {
    text = String(text || '').replace(/^﻿/, '');
    const firstLine = text.split(/\r\n|\n|\r/, 1)[0] || '';
    const delim = detectDelimiter(firstLine);

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let line = 1;
    let rowStart = 1;

    const endField = () => { row.push(field); field = ''; };
    const endRow = () => {
      endField();
      rows.push({ line: rowStart, fields: row.map(f => f.trim()) });
      row = [];
    };

    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else {
          if (c === '\n') line++;
          field += c;
        }
      } else if (c === '"' && field.trim() === '') {
        inQuotes = true;
        field = '';
      } else if (c === delim) {
        endField();
      } else if (c === '\r' || c === '\n') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        endRow();
        line++;
        rowStart = line;
      } else {
        field += c;
      }
    }
    if (field !== '' || row.length) endRow();

    return rows.filter(r => r.fields.some(f => f !== ''));
  }

  function quote(value) {
    return '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
  }

  window.CSV = { parse, quote };
})();
