const test = require('node:test');
const assert = require('node:assert/strict');
const { convert } = require('../js/importer.js');
const { parse } = require('../js/parser.js');

const CSV = `database_name,schema_name,table_name,column_name,data_type,is_primary_key
campus,enrolment,students,id,integer,YES
campus,enrolment,students,full_name,character varying(120),NO
campus,enrolment,students,born_on,date,
campus,enrolment,enrolments,student_id,integer,true
campus,enrolment,enrolments,course_id,integer,1
campus,enrolment,enrolments,"grade, final","numeric(4, 1)",false
campus,catalog,courses,id,integer,PRI
campus,catalog,courses,title,text,0
campus,catalog,courses,starts_at,timestamp with time zone,no
`;

test('converts CSV into DBML that the parser accepts', () => {
  const r = convert(CSV, { date: '2026-01-01' });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.stats, { databases: 1, schemas: 2, tables: 3, columns: 9, refs: 0 });
  const m = parse(r.dbml);
  assert.equal(m.project.name, 'campus');
  assert.deepEqual(m.tables.map((t) => t.key), ['enrolment.students', 'enrolment.enrolments', 'catalog.courses']);
  assert.equal(m.refs.length, 0);
  const students = m.tables[0];
  assert.equal(students.columns[0].pk, true);
  assert.equal(students.columns[1].type, 'character varying(120)');
  const enr = m.tables[1];
  assert.deepEqual(enr.columns.filter((c) => c.pk).map((c) => c.name), ['student_id', 'course_id']);
  assert.equal(enr.indexes[0].pk, true);
  assert.equal(enr.columns[2].name, 'grade, final');
  assert.equal(enr.columns[2].type, 'numeric(4,1)');
  assert.equal(m.tables[2].columns[2].type, 'timestamp with time zone');
  assert.deepEqual(m.groups.map((g) => g.name), ['enrolment', 'catalog']);
});

test('tab-separated text without a header, in the documented order', () => {
  const tsv = 'db\tpublic\tusers\tid\tbigint\tt\ndb\tpublic\tusers\temail\ttext\tf\n';
  const r = convert(tsv);
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings[0], /No header row/);
  const m = parse(r.dbml);
  assert.equal(m.tables[0].key, 'users');
  assert.equal(m.tables[0].columns[0].pk, true);
});

test('header columns in any order and case, extra columns ignored', () => {
  const txt = 'Table_Name;COLUMN_NAME;Data Type;is_primary_key;schema_name;database_name;ordinal\nt;a;int;Y;s;d;1\n';
  const r = convert(txt);
  assert.deepEqual(r.errors, []);
  assert.equal(parse(r.dbml).tables[0].key, 's.t');
});

test('multiple databases are kept apart', () => {
  const txt = 'database_name,schema_name,table_name,column_name,data_type,is_primary_key\nA,s,t,id,int,1\nB,s,t,id,int,1\n';
  const r = convert(txt);
  const m = parse(r.dbml);
  assert.deepEqual(m.tables.map((t) => t.key), ['A.s.t', 'B.s.t']);
  assert.equal(m.project, null);
  assert.ok(r.warnings.some((w) => /2 databases/.test(w)));
});

test('warnings and errors', () => {
  assert.match(convert('database_name,table_name\nx,y\n').errors[0], /missing schema_name/);
  assert.equal(convert('').stats.tables, 0);
  assert.match(convert('database_name,schema_name,table_name,column_name,data_type,is_primary_key\n').errors[0], /No usable rows/);
  const r = convert('database_name,schema_name,table_name,column_name,data_type,is_primary_key\nd,s,t,a,int,maybe\nd,s,t,a,int,no\nd,s,t,b,,no\nd,s,,c,int,no\n');
  assert.equal(r.warnings.length, 4);
  const m = parse(r.dbml);
  assert.deepEqual(m.tables[0].columns.map((c) => `${c.name}:${c.type}`), ['a:int', 'b:unknown']);
});

test('awkward names and types are quoted', () => {
  const r = convert('database_name,schema_name,table_name,column_name,data_type,is_primary_key\nmy db,"Sales ""EU""",Order Lines,"quote""d",USER-DEFINED,yes\n');
  const m = parse(r.dbml);
  assert.equal(m.project.name, 'my db');
  assert.equal(m.tables[0].key, 'Sales "EU".Order Lines');
  assert.equal(m.tables[0].columns[0].name, 'quote"d');
  assert.equal(m.tables[0].columns[0].type, 'USER-DEFINED');
});

const FK_HEAD = 'database_name,schema_name,table_name,column_name,data_type,is_primary_key,is_nullable,is_unique,referenced_schema,referenced_table,referenced_column,constraint_name';

test('foreign keys, unique and not null come from the optional columns', () => {
  const r = convert(`${FK_HEAD}
shop,sales,customers,id,int,YES,NO,NO,,,,
shop,sales,customers,email,text,NO,NO,YES,,,,
shop,sales,orders,id,int,YES,NO,NO,,,,
shop,sales,orders,customer_id,int,NO,NO,NO,,customers,id,fk_orders_customer
shop,sales,orders,note,text,NO,YES,NO,,,,
shop,sales,customer_profiles,customer_id,int,YES,NO,NO,sales,customers,id,
shop,sales,order_lines,order_id,int,YES,NO,NO,sales,orders,id,
shop,sales,order_lines,line_no,int,YES,NO,NO,,,,
shop,sales,shipments,id,int,YES,NO,NO,,,,
shop,sales,shipments,order_id,int,NO,NO,NO,sales,order_lines,order_id,fk_ship_line
shop,sales,shipments,line_no,int,NO,NO,NO,sales,order_lines,line_no,fk_ship_line
`, { date: '2026-01-01' });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.stats.refs, 4);
  assert.match(r.dbml, /4 foreign keys come from/);
  const m = parse(r.dbml);
  const refs = m.refs.map((x) => `${x.endpoints[0].table}.(${x.endpoints[0].columns}) ${x.op} ${x.endpoints[1].table}.(${x.endpoints[1].columns})`).sort();
  assert.deepEqual(refs, [
    'sales.customer_profiles.(customer_id) - sales.customers.(id)',   // the referencing column is the whole primary key
    'sales.order_lines.(order_id) > sales.orders.(id)',
    'sales.orders.(customer_id) > sales.customers.(id)',             // empty referenced_schema: the same schema
    'sales.shipments.(order_id,line_no) > sales.order_lines.(order_id,line_no)',
  ]);
  const cols = new Map(m.tables.flatMap((t) => t.columns.map((c) => [`${t.name}.${c.name}`, c])));
  assert.equal(cols.get('customers.email').unique, true);
  assert.equal(cols.get('orders.customer_id').notNull, true);
  assert.equal(!!cols.get('orders.note').notNull, false);
});

test('foreign keys to tables or columns that are not in the input are skipped with a warning', () => {
  const r = convert(`${FK_HEAD}
d,s,a,id,int,YES,NO,NO,,,,
d,s,a,b_id,int,NO,NO,NO,s,b,id,
d,s,a,c_id,int,NO,NO,NO,s,a,nope,
`);
  assert.equal(r.stats.refs, 0);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /references s\.b, which isn't in the input/);
  assert.match(r.warnings[1], /references a\.nope/);
  assert.equal(parse(r.dbml).refs.length, 0);
});

test('information_schema and tool column names are understood', () => {
  const r = convert('table_catalog,table_schema,table_name,column_name,data_type,is_primary_key,foreign_table_schema,foreign_table_name,foreign_column_name\n' +
    'd,s,users,id,int,YES,,,\nd,s,posts,id,int,YES,,,\nd,s,posts,author_id,int,NO,s,users,id\n');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(parse(r.dbml).refs.map((x) => x.endpoints[1].table), ['s.users']);
});

test('foreign keys across several databases stay inside their database', () => {
  const r = convert(`${FK_HEAD}\nA,s,t,id,int,YES,NO,NO,,,,\nA,s,u,t_id,int,NO,NO,NO,s,t,id,\nB,s,t,id,int,YES,NO,NO,,,,\n`);
  const m = parse(r.dbml);
  assert.deepEqual(m.refs.map((x) => x.endpoints[1].table), ['A.s.t']);
});

test('the benchmark fixtures import with every foreign key', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const [f, n] of [['retail.csv', 68], ['hr.csv', 33], ['warehouse.csv', 26]]) {
    const r = convert(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
    assert.deepEqual(r.warnings, [], f);
    assert.equal(r.stats.refs, n, f);
    assert.equal(parse(r.dbml).refs.length, n, f);
  }
});
