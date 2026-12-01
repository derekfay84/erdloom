/*
 * Information-schema importer: turns rows of
 *   database_name, schema_name, table_name, column_name, data_type, is_primary_key
 * (CSV, TSV or other delimited text) into DBML. With a header row, these optional
 * columns are read too:
 *   is_nullable, is_unique                                 -> not null, unique
 *   referenced_schema, referenced_table, referenced_column -> foreign keys
 *   constraint_name                                        -> joins the rows of a composite foreign key
 * Without foreign-key columns no relationships are created here; js/suggest.js
 * can propose them afterwards.
 * Works in the browser (window.DBMLImport) and in Node (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DBMLImport = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FIELDS = ['database_name', 'schema_name', 'table_name', 'column_name', 'data_type', 'is_primary_key'];
  const OPTIONAL = ['is_nullable', 'is_unique', 'referenced_schema', 'referenced_table', 'referenced_column', 'constraint_name'];
  // Other names the same columns go by in information_schema queries and database tools.
  const ALIASES = {
    database_name: ['table_catalog', 'database', 'catalog_name'],
    schema_name: ['table_schema', 'schema'],
    table_name: ['table'],
    column_name: ['column'],
    is_primary_key: ['primary_key', 'is_pk', 'pk'],
    is_nullable: ['nullable'],
    is_unique: ['unique'],
    referenced_schema: ['referenced_table_schema', 'foreign_table_schema', 'foreign_schema', 'ref_schema'],
    referenced_table: ['referenced_table_name', 'foreign_table_name', 'foreign_table', 'ref_table'],
    referenced_column: ['referenced_column_name', 'foreign_column_name', 'foreign_column', 'ref_column'],
    constraint_name: ['fk_name', 'foreign_key_name', 'fk_constraint_name'],
  };
  const TRUE_RE = /^(true|t|yes|y|1|pri|primary|primary key|pk|x)$/i;
  const FALSE_RE = /^(false|f|no|n|0|-|null)?$/i;

  // ------------------------------------------------------------- delimited text
  function detectDelimiter(text) {
    const line = text.split(/\r?\n/).find((l) => l.trim()) || '';
    let best = ',', bestCount = 0;
    for (const d of [',', '\t', ';', '|']) {
      let count = 0, inQ = false;
      for (const ch of line) {
        if (ch === '"') inQ = !inQ;
        else if (ch === d && !inQ) count++;
      }
      if (count > bestCount) { best = d; bestCount = count; }
    }
    return best;
  }

  // RFC 4180-style parsing: quoted fields, "" escapes, newlines inside quotes.
  function parseDelimited(text, delim) {
    const rows = [];
    let row = [], field = '', inQ = false, line = 1, rowLine = 1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
        } else {
          if (ch === '\n') line++;
          field += ch;
        }
        continue;
      }
      if (ch === '"' && field.trim() === '') { field = ''; inQ = true; }
      else if (ch === delim) { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field);
        rows.push({ cells: row, line: rowLine });
        row = []; field = ''; line++; rowLine = line;
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push({ cells: row, line: rowLine }); }
    return rows.filter((r) => r.cells.some((c) => c.trim() !== ''));
  }

  const normHeader = (s) => s.trim().replace(/^"|"$/g, '').toLowerCase().replace(/[\s-]+/g, '_');

  function readRows(text) {
    const errors = [], warnings = [];
    text = String(text || '').replace(/^﻿/, '');
    if (!text.trim()) return { rows: [], errors, warnings };
    const delim = detectDelimiter(text);
    const raw = parseDelimited(text, delim);
    if (!raw.length) return { rows: [], errors, warnings };

    let index = null, body = raw;
    const header = raw[0].cells.map(normHeader);
    const find = (f) => [f, ...(ALIASES[f] || [])].map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
    if (FIELDS.some((f) => find(f) >= 0)) {
      const missing = FIELDS.filter((f) => find(f) < 0);
      if (missing.length) {
        errors.push(`The header row is missing ${missing.join(', ')}.`);
        return { rows: [], errors, warnings };
      }
      index = Object.fromEntries([...FIELDS, ...OPTIONAL].map((f) => [f, find(f)]).filter(([, i]) => i >= 0));
      body = raw.slice(1);
      if ((index.referenced_table >= 0) !== (index.referenced_column >= 0)) {
        warnings.push('Foreign keys need both referenced_table and referenced_column, so none were read.');
        delete index.referenced_table; delete index.referenced_column;
      }
    } else {
      index = Object.fromEntries(FIELDS.map((f, i) => [f, i]));
      warnings.push('No header row found, so the columns are read in the order database_name, schema_name, table_name, column_name, data_type, is_primary_key.');
    }

    const flag = (v, name, r) => {
      if (TRUE_RE.test(v)) return true;
      if (!FALSE_RE.test(v)) warnings.push(`Line ${r.line}: ${name} “${v}” not recognised, treated as false.`);
      return false;
    };
    const rows = [];
    for (const r of body) {
      const get = (f) => (index[f] === undefined ? '' : (r.cells[index[f]] ?? '').trim());
      const row = Object.fromEntries(FIELDS.map((f) => [f, get(f)]));
      if (r.cells.length < 4) { warnings.push(`Line ${r.line}: skipped — expected 6 values, found ${r.cells.length}.`); continue; }
      if (!row.table_name || !row.column_name) { warnings.push(`Line ${r.line}: skipped — table_name and column_name are required.`); continue; }
      const pk = row.is_primary_key;
      if (TRUE_RE.test(pk)) row.is_primary_key = true;
      else if (FALSE_RE.test(pk)) row.is_primary_key = false;
      else { warnings.push(`Line ${r.line}: is_primary_key “${pk}” not recognised, treated as false.`); row.is_primary_key = false; }
      if (!row.data_type) { warnings.push(`Line ${r.line}: ${row.table_name}.${row.column_name} has no data_type, so it is set to “unknown”.`); row.data_type = 'unknown'; }
      // Optional columns: left undefined when the input doesn't have them.
      if (index.is_nullable !== undefined && get('is_nullable')) row.nullable = flag(get('is_nullable'), 'is_nullable', r);
      if (index.is_unique !== undefined) row.unique = flag(get('is_unique'), 'is_unique', r);
      if (index.referenced_table !== undefined && get('referenced_table')) {
        if (!get('referenced_column')) warnings.push(`Line ${r.line}: ${row.table_name}.${row.column_name} names referenced_table but no referenced_column, so its foreign key is skipped.`);
        else row.ref = { schema: get('referenced_schema'), table: get('referenced_table'), column: get('referenced_column'), constraint: get('constraint_name') };
      }
      row.line = r.line;
      rows.push(row);
    }
    if (!rows.length && !errors.length) errors.push('No usable rows were found.');
    return { rows, errors, warnings, delimiter: delim };
  }

  // ------------------------------------------------------------------ DBML out
  const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const quote = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const ident = (s) => (IDENT.test(s) ? s : quote(s));
  const SIMPLE_TYPE = /^[A-Za-z_][A-Za-z0-9_]*(\s*\(\s*[A-Za-z0-9_]+(\s*,\s*[A-Za-z0-9_]+)*\s*\))?(\[\])*$/;
  const typeText = (t) => (SIMPLE_TYPE.test(t) ? t.replace(/\s+/g, '') : quote(t));

  function toDbml(rows, opts = {}) {
    const warnings = [];
    const groupBySchema = opts.groupBySchema !== false;
    const databases = [...new Set(rows.map((r) => r.database_name))];
    const multiDb = databases.length > 1;

    // table key -> { qualifier, name, columns }
    const tables = new Map();
    for (const r of rows) {
      const schema = multiDb ? [r.database_name, r.schema_name].filter(Boolean).join('.') : r.schema_name;
      const key = `${schema}\u0000${r.table_name}`;
      if (!tables.has(key)) tables.set(key, { schema, rawSchema: r.schema_name, db: r.database_name, name: r.table_name, columns: [], seen: new Set() });
      const t = tables.get(key);
      if (t.seen.has(r.column_name)) {
        warnings.push(`Line ${r.line}: duplicate column ${r.table_name}.${r.column_name} skipped.`);
        continue;
      }
      t.seen.add(r.column_name);
      t.columns.push({ name: r.column_name, type: r.data_type, pk: r.is_primary_key, nullable: r.nullable, unique: r.unique, ref: r.ref, line: r.line });
    }
    if (multiDb) warnings.push(`Rows come from ${databases.length} databases, so each table is qualified as “database.schema”.`);

    const tableRef = (t) => (t.schema ? `${ident(t.schema)}.${ident(t.name)}` : ident(t.name));
    const sole = (t, c) => c.pk && t.columns.filter((x) => x.pk).length === 1;

    // Foreign keys: rows that share a constraint_name form one (composite) key;
    // a referenced_schema left empty means the referencing table's own schema.
    const fks = new Map();   // "table key|constraint" -> { from, cols: [{ col, target }] }
    let fkInput = false;
    for (const [key, t] of tables) {
      for (const c of t.columns) {
        if (!c.ref) continue;
        fkInput = true;
        const refSchema = c.ref.schema || t.rawSchema;
        const schema = multiDb ? [t.db, refSchema].filter(Boolean).join('.') : refSchema;
        const target = tables.get(`${schema}\u0000${c.ref.table}`);
        const name = `${t.name}.${c.name}`;
        if (!target) { warnings.push(`Line ${c.line}: ${name} references ${[c.ref.schema, c.ref.table].filter(Boolean).join('.')}, which isn't in the input, so that foreign key is skipped.`); continue; }
        if (!target.seen.has(c.ref.column)) { warnings.push(`Line ${c.line}: ${name} references ${target.name}.${c.ref.column}, which isn't in the input, so that foreign key is skipped.`); continue; }
        const id = c.ref.constraint ? `${key}|${c.ref.constraint}` : `${key}|${c.name}`;
        if (!fks.has(id)) fks.set(id, { from: t, cols: [] });
        fks.get(id).cols.push({ col: c, target, column: c.ref.column });
      }
    }
    const inline = new Map();   // column -> "ref: > ..." for single-column keys
    const composite = [];
    for (const fk of fks.values()) {
      const targets = new Set(fk.cols.map((x) => x.target));
      if (targets.size > 1) {
        warnings.push(`Line ${fk.cols[0].col.line}: the rows of one foreign key on ${fk.from.name} point at different tables, so it is skipped.`);
        continue;
      }
      const target = fk.cols[0].target;
      if (fk.cols.length === 1) {
        const { col, column } = fk.cols[0];
        const op = sole(fk.from, col) || col.unique ? '-' : '>';
        inline.set(col, `ref: ${op} ${tableRef(target)}.${ident(column)}`);
      } else {
        const list = (xs) => `(${xs.map(ident).join(', ')})`;
        composite.push(`Ref: ${tableRef(fk.from)}.${list(fk.cols.map((x) => x.col.name))} > ${tableRef(target)}.${list(fk.cols.map((x) => x.column))}`);
      }
    }
    const refCount = inline.size + composite.length;

    const out = [];
    const today = opts.date || new Date().toISOString().slice(0, 10);
    out.push(`// Imported from information schema on ${today}.`);
    if (!fkInput) out.push('// This input has no foreign-key information, so no relationships are defined here.');
    else out.push(`// ${refCount} foreign key${refCount === 1 ? '' : 's'} come${refCount === 1 ? 's' : ''} from the referenced_table and referenced_column values.`);
    out.push('');
    if (!multiDb && databases[0]) {
      out.push(`Project ${ident(databases[0])} {`);
      out.push("  Note: 'Imported from information schema'");
      out.push('}');
      out.push('');
    }

    let columns = 0;
    for (const t of tables.values()) {
      const pks = t.columns.filter((c) => c.pk);
      out.push(`Table ${tableRef(t)} {`);
      for (const c of t.columns) {
        columns++;
        const settings = [];
        if (pks.length === 1 && c.pk) settings.push('pk');
        else if (c.nullable === false) settings.push('not null');
        if (c.unique && !(pks.length === 1 && c.pk)) settings.push('unique');
        if (inline.has(c)) settings.push(inline.get(c));
        out.push(`  ${ident(c.name)} ${typeText(c.type)}${settings.length ? ` [${settings.join(', ')}]` : ''}`);
      }
      if (pks.length > 1) {
        out.push('');
        out.push('  indexes {');
        out.push(`    (${pks.map((c) => ident(c.name)).join(', ')}) [pk]`);
        out.push('  }');
      }
      out.push('}');
      out.push('');
    }
    if (composite.length) {
      out.push(...composite);
      out.push('');
    }

    const schemas = [...new Set([...tables.values()].map((t) => t.schema).filter(Boolean))];
    if (groupBySchema && schemas.length > 1) {
      for (const s of schemas) {
        out.push(`TableGroup ${ident(s)} {`);
        for (const t of tables.values()) if (t.schema === s) out.push(`  ${tableRef(t)}`);
        out.push('}');
        out.push('');
      }
    }

    return {
      dbml: out.join('\n').replace(/\n+$/, '\n'),
      stats: { databases: databases.filter(Boolean).length, schemas: schemas.length, tables: tables.size, columns, refs: refCount },
      warnings,
    };
  }

  function convert(text, opts) {
    const read = readRows(text);
    if (read.errors.length) return { dbml: '', stats: null, errors: read.errors, warnings: read.warnings };
    const res = toDbml(read.rows, opts);
    return { dbml: res.dbml, stats: res.stats, errors: [], warnings: read.warnings.concat(res.warnings) };
  }

  return { convert, readRows, toDbml, parseDelimited, detectDelimiter, FIELDS, OPTIONAL };
});
