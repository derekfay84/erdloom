const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('../js/parser.js');
const { convert } = require('../js/importer.js');
const { suggestRefs, suggestGroups, junctionTables, toDbml, applyToDbml, moves, louvain, words, singular } = require('../js/suggest.js');

const rows = (lines) => convert(`database_name,schema_name,table_name,column_name,data_type,is_primary_key\n${lines.join('\n')}\n`).dbml;
const refText = (r) => `${r.from.table}.${r.from.column} ${r.op} ${r.to.table}.${r.to.column}`;

const SHOP = rows([
  'shop,public,customers,id,bigint,YES',
  'shop,public,customers,email,text,NO',
  'shop,public,customers,referred_by_customer_id,bigint,NO',
  'shop,public,addresses,id,bigint,YES',
  'shop,public,addresses,customer_id,bigint,NO',
  'shop,public,orders,id,bigint,YES',
  'shop,public,orders,customer_id,bigint,NO',
  'shop,public,orders,billing_address_id,bigint,NO',
  'shop,public,orders,status,varchar(20),NO',
  'shop,public,order_items,order_id,bigint,YES',
  'shop,public,order_items,product_id,bigint,YES',
  'shop,public,products,id,bigint,YES',
  'shop,public,products,category_id,int,NO',
  'shop,public,categories,id,int,YES',
  'shop,public,categories,parent_id,int,NO',
  'shop,public,invoices,invoice_id,bigint,YES',
  'shop,public,invoices,orderId,bigint,NO',
  'shop,public,payments,id,bigint,YES',
  'shop,public,payments,invoice_id,bigint,NO',
  'shop,public,auth_users,id,uuid,YES',
  'shop,public,auth_sessions,id,uuid,YES',
  'shop,public,auth_sessions,user_id,uuid,NO',
  'shop,public,auth_tokens,id,uuid,YES',
  'shop,public,auth_tokens,session_id,uuid,NO',
]);

test('words and singular forms', () => {
  assert.deepEqual(words('billingAddressID'), ['billing', 'address', 'id']);
  assert.deepEqual(words('Order-Items'), ['order', 'items']);
  assert.equal(singular('categories'), 'category');
  assert.equal(singular('addresses'), 'address');
  assert.equal(singular('boxes'), 'box');
  assert.equal(singular('people'), 'person');
  assert.equal(singular('status'), 'status');
});

test('suggests references from names, keys and types', () => {
  const refs = suggestRefs(parse(SHOP));
  const got = new Map(refs.map((r) => [refText(r), r]));
  for (const want of [
    'addresses.customer_id > customers.id',
    'orders.customer_id > customers.id',
    'order_items.order_id > orders.id',
    'order_items.product_id > products.id',
    'products.category_id > categories.id',
    'invoices.orderId > orders.id',
    'payments.invoice_id > invoices.invoice_id',
    'categories.parent_id > categories.id',
    'customers.referred_by_customer_id > customers.id',
    'orders.billing_address_id > addresses.id',
    'auth_sessions.user_id > auth_users.id',
    'auth_tokens.session_id > auth_sessions.id',
  ]) assert.ok(got.has(want), `missing ${want}`);
  assert.equal(got.get('orders.customer_id > customers.id').level, 'high');
  assert.equal(got.get('orders.billing_address_id > addresses.id').level, 'medium');
  assert.ok(got.get('orders.billing_address_id > addresses.id').reasons[0].includes('role: billing'));
  // status is varchar and nothing is called "statuses": no suggestion
  assert.ok(!refs.some((r) => r.from.column === 'status'));
  // a table's own id column never points anywhere
  assert.ok(!refs.some((r) => r.from.column === 'id'));
});

test('type mismatches are dropped and missing primary keys lower confidence', () => {
  const src = rows([
    'd,s,users,id,uuid,YES',
    'd,s,posts,id,int,YES',
    'd,s,posts,user_id,int,NO',      // int -> uuid: not a match
    'd,s,teams,id,int,NO',           // no declared primary key
    'd,s,posts,team_id,int,NO',
  ]);
  const refs = suggestRefs(parse(src));
  assert.ok(!refs.some((r) => r.from.column === 'user_id'));
  const team = refs.find((r) => r.from.column === 'team_id');
  assert.equal(team.to.column, 'id');
  assert.ok(team.confidence < 0.8);
  assert.ok(team.reasons.some((x) => /no primary key/.test(x)));
});

test('one-to-one when the referencing column is the primary key or unique', () => {
  const src = 'Table users { id int [pk] }\nTable user_profiles { user_id int [pk]\n bio text }\nTable passports { id int [pk]\n user_id int [unique] }';
  const refs = suggestRefs(parse(src));
  assert.equal(refs.find((r) => r.from.table === 'user_profiles').op, '-');
  assert.equal(refs.find((r) => r.from.table === 'passports').cardinality, 'one-to-one');
});

test('a primary key named after another table is not a target', () => {
  const src = 'Table tools { id int [pk] }\nTable tool_manuals { tool_id int [pk]\n url text }\nTable bookings { id int [pk]\n tool_id int }';
  const refs = suggestRefs(parse(src));
  assert.deepEqual(refs.map(refText).sort(), ['bookings.tool_id > tools.id', 'tool_manuals.tool_id - tools.id']);
});

test('existing references are not suggested again', () => {
  const src = 'Table users { id int [pk] }\nTable posts { id int [pk]\n user_id int [ref: > users.id]\n editor_user_id int }';
  const refs = suggestRefs(parse(src));
  assert.deepEqual(refs.map(refText), ['posts.editor_user_id > users.id']);
});

test('prefers the same schema when a table name exists in several', () => {
  const src = 'Table sales.customers { id int [pk] }\nTable crm.customers { id int [pk] }\nTable sales.orders { id int [pk]\n customer_id int }';
  const refs = suggestRefs(parse(src));
  assert.deepEqual(refs.map(refText), ['sales.orders.customer_id > sales.customers.id']);
});

test('louvain splits two linked cliques', () => {
  const e = [[0, 1, 1], [1, 2, 1], [0, 2, 1], [3, 4, 1], [4, 5, 1], [3, 5, 1], [2, 3, 1]];
  const c = louvain(6, e);
  assert.equal(c[0], c[1]); assert.equal(c[1], c[2]);
  assert.equal(c[3], c[4]); assert.equal(c[4], c[5]);
  assert.notEqual(c[0], c[3]);
});

test('groups from relationships and shared prefixes', () => {
  const m = parse(SHOP);
  const refs = suggestRefs(m).filter((r) => r.level !== 'low');
  const { groups } = suggestGroups(m, refs);
  const auth = groups.find((g) => g.name === 'auth');
  assert.ok(auth, 'auth group');
  assert.deepEqual(auth.tables, ['auth_users', 'auth_sessions', 'auth_tokens']);
  const orders = groups.find((g) => g.tables.includes('orders'));
  assert.ok(orders.tables.includes('customers'));
  assert.ok(!orders.tables.includes('auth_users'));
  // every table appears in at most one group
  const all = groups.flatMap((g) => g.tables);
  assert.equal(new Set(all).size, all.length);
});

test('tables already in a group are left out, and tiny schemas get no groups', () => {
  const m = parse(`${SHOP}\nTableGroup billing { invoices\n payments }\n`);
  const res = suggestGroups(m, suggestRefs(m));
  assert.equal(res.skipped, 2);
  assert.ok(!res.groups.some((g) => g.tables.includes('invoices')));
  assert.ok(!res.groups.some((g) => g.name === 'billing'));
  assert.deepEqual(suggestGroups(parse('Table a { id int }\nTable b { a_id int }')).groups, []);
});

test('accepted suggestions become DBML that parses with the schema', () => {
  const m = parse(SHOP);
  const refs = suggestRefs(m);
  const { groups } = suggestGroups(m, refs);
  const out = toDbml(m, refs, groups, { date: '2026-01-01' });
  assert.match(out, /^\/\/ Suggested/);
  assert.match(out, /^Ref: orders\.customer_id > customers\.id$/m);
  assert.ok(!/public\./.test(out));
  const after = parse(`${SHOP}\n${out}`);
  assert.equal(after.refs.length, refs.length);
  assert.equal(after.groups.length, groups.length);
  assert.equal(toDbml(m, [], []), '');
});

test('awkward names are quoted in the output', () => {
  const src = 'Table "Sales EU"."Order Lines" { id int [pk]\n "product id" int }\nTable "Sales EU".products { id int [pk] }';
  const m = parse(src);
  const refs = suggestRefs(m);
  assert.deepEqual(refs.map(refText), ['Sales EU.Order Lines.product id > Sales EU.products.id']);
  const out = toDbml(m, refs, []);
  assert.match(out, /Ref: "Sales EU"\."Order Lines"\."product id" > "Sales EU"\.products\.id/);
  assert.equal(parse(`${src}\n${out}`).refs.length, 1);
});

test('abbreviated names match their table, either way round', () => {
  const src = 'Table Department { DepartmentID int [pk] }\nTable Employee { EmployeeID int [pk]\n DeptID int\n MgrID int\n EmpNo varchar }\n' +
    'Table BankAcct { BankAcctID int [pk] }\nTable Payment { PaymentID int [pk]\n bank_account_id int }';
  const refs = suggestRefs(parse(src));
  const got = new Map(refs.map((r) => [refText(r), r]));
  assert.ok(got.get('Employee.DeptID > Department.DepartmentID').reasons[0].includes('abbreviation'));
  assert.equal(got.get('Employee.DeptID > Department.DepartmentID').level, 'medium');
  assert.ok(got.has('Payment.bank_account_id > BankAcct.BankAcctID'));
  assert.ok(got.has('Employee.MgrID > Employee.EmployeeID'), 'a manager is an employee');
  assert.ok(!refs.some((r) => r.from.column === 'EmpNo'), "an employee's own number is not a reference");
});

test('columns that name a person by their role point at the people table', () => {
  const src = 'Table users { id uuid [pk] }\nTable teams { id int [pk] }\n' +
    'Table posts { id int [pk]\n created_by uuid\n approved_by_id uuid\n owner_id uuid\n group_by varchar\n edited_by varchar\n team_id int }';
  const refs = suggestRefs(parse(src));
  assert.deepEqual(refs.filter((r) => r.to.table === 'users').map((r) => r.from.column).sort(), ['approved_by_id', 'created_by', 'owner_id']);
  // group_by is not a person, and a varchar can't hold a uuid
  assert.ok(!refs.some((r) => ['group_by', 'edited_by'].includes(r.from.column)));
  assert.ok(refs.find((r) => r.from.column === 'created_by').reasons[0].includes('person'));
});

test('warehouse tables with no declared keys: keys named after the table are assumed', () => {
  const src = 'Table DIM_CUSTOMER { CUSTOMER_KEY "NUMBER(38,0)"\n CUSTOMER_ID VARCHAR }\nTable DIM_DATE { DATE_KEY "NUMBER(38,0)"\n CALENDAR_DATE DATE }\n' +
    'Table DIM_EMPLOYEE { EMPLOYEE_KEY "NUMBER(38,0)" }\n' +
    'Table FCT_SALES { SALES_KEY "NUMBER(38,0)"\n CUSTOMER_KEY "NUMBER(38,0)"\n ORDER_DATE_KEY "NUMBER(38,0)"\n SALES_REP_KEY "NUMBER(38,0)"\n ORDER_ID VARCHAR }\n' +
    'Table FCT_RETURNS { SALES_KEY "NUMBER(38,0)" }';
  const refs = suggestRefs(parse(src));
  assert.deepEqual(refs.map(refText).sort(), [
    'FCT_RETURNS.SALES_KEY > FCT_SALES.SALES_KEY',
    'FCT_SALES.CUSTOMER_KEY > DIM_CUSTOMER.CUSTOMER_KEY',
    'FCT_SALES.ORDER_DATE_KEY > DIM_DATE.DATE_KEY',
    'FCT_SALES.SALES_REP_KEY > DIM_EMPLOYEE.EMPLOYEE_KEY',
  ]);
  assert.ok(refs.every((r) => r.level !== 'low'));
  assert.ok(refs[0].reasons.some((x) => /declares no primary key/.test(x)));
});

test('junction tables are recognised and their references say so', () => {
  const src = 'Table orders { id int [pk] }\nTable products { id int [pk] }\nTable tags { id int [pk] }\n' +
    'Table order_items { order_id int [pk]\n product_id int [pk]\n qty int }\n' +
    'Table product_tags { id int [pk]\n product_id int\n tag_id int\n created_at timestamp }\n' +
    'Table payments { id int [pk]\n order_id int\n product_id int\n amount numeric }';
  const m = parse(src);
  const refs = suggestRefs(m);
  const j = junctionTables(m, refs);
  assert.deepEqual(j.map((x) => `${x.table}: ${x.links.join(' + ')}`), ['order_items: orders + products', 'product_tags: products + tags']);
  assert.ok(refs.find((r) => r.from.table === 'order_items').junction);
  assert.ok(refs.find((r) => r.from.table === 'order_items').reasons.some((x) => /many-to-many/.test(x)));
  assert.ok(!refs.find((r) => r.from.table === 'payments').junction, 'payments has its own data');
  // declared refs count too
  assert.equal(junctionTables(parse(`${src}\nRef: order_items.order_id > orders.id\nRef: order_items.product_id > products.id`)).length, 1);
});

const fixture = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures', f), 'utf8');

test('large schema groups are split, and taking a split moves tables out of the old group', () => {
  // the whole retail fixture in one TableGroup, as an import of a single big schema would be
  const { convert: importCsv } = require('../js/importer.js');
  const { keepColumns, CORE } = require('./benchmark.js');
  const base = importCsv(keepColumns(fixture('retail.csv'), CORE), { groupBySchema: false, date: '2026-01-01' }).dbml;
  const m0 = parse(base);
  const src = `${base}\nTableGroup everything {\n${m0.tables.map((t) => `  ${t.schema}.${t.name}`).join('\n')}\n}\n`;
  const m = parse(src);
  const refs = suggestRefs(m).filter((r) => r.level !== 'low');
  const { groups, skipped } = suggestGroups(m, refs);
  assert.equal(skipped, 0);
  assert.ok(groups.length >= 4, `${groups.length} groups`);
  assert.ok(groups.every((g) => g.replaces === 'everything' && g.name.startsWith('everything_') && g.tables.length >= 3));
  assert.ok(groups[0].reasons[0].startsWith('part of everything'));

  // take two of them: their tables leave "everything", the rest stay
  const taken = groups.slice(0, 2);
  const out = applyToDbml(src, m, [], taken, { date: '2026-01-01' });
  const after = parse(out);
  const everything = after.groups.find((g) => g.name === 'everything');
  const moved = taken.flatMap((g) => g.tables);
  assert.equal(everything.tables.length, m0.tables.length - moved.length);
  assert.ok(moved.every((k) => !everything.tables.includes(k)));
  assert.deepEqual(after.groups.map((g) => g.name).slice(1), taken.map((g) => g.name));
  assert.deepEqual(moves(m, taken), [{ group: 'everything', tables: moved, emptied: false }]);

  // take them all: the old group goes
  const all = parse(applyToDbml(src, m, refs, groups));
  assert.ok(!all.groups.some((g) => g.name === 'everything'));
  assert.equal(all.refs.length, refs.length);
  const grouped = all.groups.flatMap((g) => g.tables);
  assert.equal(new Set(grouped).size, grouped.length, 'every table in at most one group');
});

test('small TableGroups are not split', () => {
  const src = `${SHOP}\nTableGroup billing { invoices\n payments }\n`;
  const m = parse(src);
  assert.ok(!suggestGroups(m, suggestRefs(m)).groups.some((g) => g.replaces));
  assert.equal(applyToDbml(src, m, [], []), `${src.replace(/\s+$/, '')}\n`);
});

test('benchmark: suggestions find the foreign keys of realistic schemas', () => {
  const { evaluate } = require('./benchmark.js');
  for (const f of ['retail.csv', 'hr.csv', 'warehouse.csv']) {
    const r = evaluate(fixture(f));
    // what is ticked by default should be right, and should be nearly everything
    assert.ok(r.ticked.precision >= 95, `${f}: precision ${r.ticked.precision}% (${r.wrong.join(', ')})`);
    assert.ok(r.ticked.recall >= 95, `${f}: recall ${r.ticked.recall}% (missed ${r.missed.join(', ')})`);
    assert.ok(r.all.recall >= 97, `${f}: recall of all suggestions ${r.all.recall}%`);
    assert.equal(r.flatGroups.tablesGrouped, r.tables, `${f}: every table in a group`);
    assert.ok(r.flatGroups.sameSchema >= 70, `${f}: ${r.flatGroups.sameSchema}% of grouped tables share their group's schema`);
  }
});
