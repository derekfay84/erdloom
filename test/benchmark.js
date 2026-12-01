/*
 * Accuracy benchmark for js/suggest.js.
 *
 * Each fixture in test/fixtures is an information-schema export that also lists
 * every foreign key (referenced_schema, referenced_table, referenced_column).
 * The benchmark imports it without those columns, the way most exports arrive,
 * runs Suggest, and scores the suggestions against the real foreign keys.
 *
 *   node test/benchmark.js     prints a table of results
 *   evaluate(csvText, opts)    returns the numbers (used by suggest.test.js)
 */
const { convert, parseDelimited, detectDelimiter } = require('../js/importer.js');
const { parse } = require('../js/parser.js');
const { suggestRefs, suggestGroups } = require('../js/suggest.js');

const CORE = ['database_name', 'schema_name', 'table_name', 'column_name', 'data_type', 'is_primary_key'];
const tableKey = (schema, name) => (schema && schema !== 'public' ? `${schema}.${name}` : name);

// The fixture's own foreign keys, read straight from the CSV.
function truthOf(text) {
  const rows = parseDelimited(text, detectDelimiter(text)).map((r) => r.cells);
  const head = rows[0];
  const at = (f) => head.indexOf(f);
  const truth = new Set();
  const schemaOf = new Map();
  for (const r of rows.slice(1)) {
    schemaOf.set(tableKey(r[at('schema_name')], r[at('table_name')]), r[at('schema_name')]);
    if (!r[at('referenced_table')]) continue;
    truth.add(`${tableKey(r[at('schema_name')], r[at('table_name')])}.${r[at('column_name')]}>` +
      `${tableKey(r[at('referenced_schema')], r[at('referenced_table')])}.${r[at('referenced_column')]}`);
  }
  return { truth, schemaOf };
}

// The same rows with only the given columns, as CSV.
function keepColumns(text, fields) {
  const rows = parseDelimited(text, detectDelimiter(text)).map((r) => r.cells);
  const idx = fields.map((f) => rows[0].indexOf(f));
  const q = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return rows.map((r) => idx.map((i) => q(r[i] ?? '')).join(',')).join('\n') + '\n';
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : 100);

function evaluate(text, opts = {}) {
  const fields = opts.fields || CORE;
  const { truth, schemaOf } = truthOf(text);
  const stripped = keepColumns(text, fields);
  const model = parse(convert(stripped, { groupBySchema: true }).dbml);
  const refs = suggestRefs(model);
  const key = (r) => `${r.from.table}.${r.from.column}>${r.to.table}.${r.to.column}`;
  const ticked = refs.filter((r) => r.level !== 'low');
  const score = (list) => {
    const hit = list.filter((r) => truth.has(key(r))).length;
    return { suggested: list.length, correct: hit, precision: pct(hit, list.length), recall: pct(hit, truth.size) };
  };
  const found = new Set(refs.map(key));
  const missed = [...truth].filter((k) => !found.has(k));
  const wrong = refs.filter((r) => !truth.has(key(r))).map((r) => `${key(r)} (${r.level})`);

  // Groups, the way the app offers them after an import with "Group tables by schema" on:
  // large schema groups may be split.
  const g = suggestGroups(model, ticked);
  // ...and without schema groups, scored by how many grouped tables share their
  // group's most common schema (the schemas being the fixture author's grouping).
  const flatModel = parse(convert(stripped, { groupBySchema: false }).dbml);
  const flat = suggestGroups(flatModel, suggestRefs(flatModel).filter((r) => r.level !== 'low')).groups;
  let same = 0;
  for (const x of flat) {
    const n = new Map();
    for (const t of x.tables) n.set(schemaOf.get(t), (n.get(schemaOf.get(t)) || 0) + 1);
    same += Math.max(...n.values());
  }
  const flatGrouped = flat.reduce((s, x) => s + x.tables.length, 0);
  return {
    foreignKeys: truth.size,
    tables: model.tables.length,
    all: score(refs),
    ticked: score(ticked),
    missed,
    wrong,
    groups: { count: g.groups.length, splits: g.groups.filter((x) => x.replaces).length },
    flatGroups: { count: flat.length, tablesGrouped: flatGrouped, sameSchema: pct(same, flatGrouped) },
  };
}

module.exports = { evaluate, truthOf, keepColumns, CORE };

if (typeof require !== 'undefined' && require.main === module) {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, 'fixtures');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.csv')).sort()) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const [label, fields] of [['6 columns', CORE], ['+ is_unique', [...CORE, 'is_unique']]]) {
      const r = evaluate(text, { fields });
      console.log(`${f} (${label}): ${r.tables} tables, ${r.foreignKeys} FKs`);
      console.log(`  ticked by default: ${r.ticked.correct}/${r.ticked.suggested} correct, precision ${r.ticked.precision}%, recall ${r.ticked.recall}%`);
      console.log(`  all suggestions:   ${r.all.correct}/${r.all.suggested} correct, precision ${r.all.precision}%, recall ${r.all.recall}%`);
      console.log(`  groups without schema groups: ${r.flatGroups.count} covering ${r.flatGroups.tablesGrouped} tables, ${r.flatGroups.sameSchema}% share their group's main schema`);
      if (process.argv.includes('-v')) {
        for (const m of r.missed) console.log(`    missed ${m}`);
        for (const w of r.wrong) console.log(`    wrong  ${w}`);
      }
    }
  }
}
