/**
 * No unbounded query (the paging audit, 24 Nov 2026). Reads the service's own source with the TypeScript compiler and fails on
 * any new one:
 *  - findMany without `take`, or with one and no `orderBy` (but for rows read by their ids): Prisma then orders by id, which
 *    tempts PostgreSQL to walk the primary key;
 *  - groupBy without `take`;
 *  - count without `take` (a count reads every row it counts), or with one and no `orderBy`: Prisma then counts the first rows
 *    by id, so it reads and sorts every row the filter finds. An order by a column the filter holds to one value costs nothing;
 *  - a raw SELECT without LIMIT;
 *  - `in` / `notIn` with anything but a list fixed in the code, a filter its DTO bounds (query.x, dto.x), or inList(...),
 *    which holds it to MAX_IN values;
 *  - a relation's _count: Prisma adds up the relation's whole table for it, whatever the page;
 *  - an offset read: `skip` or a raw OFFSET, but for the paging helpers' own (boundedList's, and ks.skip), refused past MAX_SKIP.
 * What is bounded in another way is named in bounded-queries.allow.ts, by file, function and kind, with how many such queries
 * the function has and the reason. One query more than named fails, and so does one fewer: the list never outlives what it
 * excuses.
 *
 *   npx ts-node test/bounded-queries.ts
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';
import { ALLOWED } from './bounded-queries.allow';

const ROOT = join(__dirname, '..');
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) files.push(path);
  }
};
walk(join(ROOT, 'src'));

interface Found {
  key: string; // file:function:kind
  line: number;
  text: string;
}
const found: Found[] = [];

/** The method or function a node is in. */
function owner(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) && n.parent.parent.parent.kind === ts.SyntaxKind.SourceFile) return n.name.getText();
    if (ts.isConstructorDeclaration(n)) return 'constructor';
  }
  return '(top)';
}

/** The object literal an argument is, or the one a const it names was given in this file. */
function literalOf(arg: ts.Expression | undefined, source: ts.SourceFile): ts.ObjectLiteralExpression | null {
  if (!arg) return null;
  if (ts.isObjectLiteralExpression(arg)) return arg;
  if (ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg)) return literalOf(arg.expression, source);
  return null;
}

const hasProperty = (literal: ts.ObjectLiteralExpression | null, name: string) => !!literal?.properties.some((p) => p.name?.getText() === name);

/** The text of a property's value: `skip` alone is its own value. */
const valueOf = (literal: ts.ObjectLiteralExpression | null, name: string) => {
  const p = literal?.properties.find((x) => x.name?.getText() === name);
  return p && ts.isPropertyAssignment(p) ? p.initializer.getText() : name;
};

/** boundedList's own reads: given its `args` (where, orderBy, skip, take), alone or spread. */
const ofBoundedList = (call: ts.CallExpression, literal: ts.ObjectLiteralExpression | null) =>
  call.arguments[0]?.getText() === 'args' || !!literal?.properties.some((p) => ts.isSpreadAssignment(p) && p.expression.getText() === 'args');

const text = (node: ts.Node, length = 110) => node.getText().replace(/\s+/g, ' ').slice(0, length);

/** A list an IN may take as it is. */
function boundedList(value: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) return boundedList(value.expression);
  if (ts.isArrayLiteralExpression(value)) return value.elements.every((e) => !ts.isSpreadElement(e));
  if (ts.isConditionalExpression(value)) return boundedList(value.whenTrue) && boundedList(value.whenFalse);
  if (ts.isCallExpression(value)) return value.expression.getText() === 'inList';
  const shown = value.getText();
  // A constant of the code, or a filter the DTO bounds
  return /^[A-Z][A-Z0-9_]*(\.[A-Z_]+)?$/.test(shown) || /^(query|dto|q)\.[a-zA-Z]+!?$/.test(shown);
}

for (const path of files) {
  const name = relative(ROOT, path).replace(/\\/g, '/');
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const add = (node: ts.Node, kind: string) =>
    found.push({ key: `${name}:${owner(node)}:${kind}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: text(node) });
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const literal = literalOf(node.arguments[0], source);
      const onModel = /(^|\.)(prisma|tx|db)\.[a-zA-Z]+\.[a-zA-Z]+$/.test(node.expression.getText().replace(/[?!]/g, ''));
      if ((method === 'findMany' || method === 'groupBy') && onModel) {
        if (!hasProperty(literal, 'take') && !ofBoundedList(node, literal)) add(node, method);
        if (hasProperty(literal, 'take') && !hasProperty(literal, 'orderBy') && !/\bid: \{ in: (inList\(|idsOf\(|\[)/.test(text(node, 400))) add(node, 'order');
        if (hasProperty(literal, 'skip') && valueOf(literal, 'skip') !== 'ks.skip') add(node, 'skip');
      }
      if (method === 'count' && onModel && !hasProperty(literal, 'take') && !ofBoundedList(node, literal)) add(node, 'count');
      if (method === 'count' && onModel && hasProperty(literal, 'take') && !hasProperty(literal, 'orderBy')) add(node, 'count-order');
      if (method === 'query' && /(pool|client)$/i.test(node.expression.expression.getText()) && node.arguments[0]) {
        const sql = node.arguments[0].getText();
        if (/\bSELECT\b/i.test(sql) && !/\bLIMIT\b/i.test(sql)) add(node, 'sql');
        if (/\bOFFSET\b/.test(sql)) add(node, 'offset');
      }
    }
    // The readers' own helpers: readQuery(pool, source, sql, params) and this.query(sql, params)
    if (ts.isCallExpression(node) && /^(readQuery|this\.query)$/.test(node.expression.getText())) {
      const sql = node.arguments.map((a) => a.getText()).find((a) => /\bSELECT\b/i.test(a));
      if (sql && !/\bLIMIT\b/i.test(sql)) add(node, 'sql');
      if (sql && /\bOFFSET\b/.test(sql)) add(node, 'offset');
    }
    if (ts.isTaggedTemplateExpression(node) && /(\$queryRaw|Prisma\.sql)$/.test(node.tag.getText())) {
      const sql = node.template.getText();
      // A whole statement: a piece of one (Prisma.sql`i.name ILIKE ...`) starts with no SELECT or WITH
      if (/^`\s*(SELECT|WITH)\b/i.test(sql) && !/\bLIMIT\b/i.test(sql) && !/FOR (NO KEY )?(UPDATE|SHARE)/.test(sql)) add(node, 'sql');
      if (/\bOFFSET\b/.test(sql)) add(node, 'offset');
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === '_count' && hasProperty(literalOf(node.initializer, source), 'select')) add(node, 'relation-count');
    if (ts.isPropertyAssignment(node) && (node.name.getText() === 'in' || node.name.getText() === 'notIn') && !boundedList(node.initializer)) add(node, 'in');
    ts.forEachChild(node, visit);
  };
  visit(source);
}

let failed = 0;
const seen = new Map<string, number>();
for (const f of found) {
  const nth = (seen.get(f.key) ?? 0) + 1;
  seen.set(f.key, nth);
  if (nth <= (ALLOWED[f.key]?.[0] ?? 0)) continue;
  failed++;
  console.log(`FAIL  ${f.key.split(':')[0]}:${f.line} ${f.key.split(':').slice(1).join(' ')}: ${f.text}`);
}
for (const [key, [allowed]] of Object.entries(ALLOWED)) {
  const has = seen.get(key) ?? 0;
  if (has >= allowed) continue;
  failed++;
  console.log(`FAIL  ${key}: ${allowed} allowed, ${has} found: correct bounded-queries.allow.ts`);
}
console.log(failed ? `\n${failed} unbounded` : `${found.length} of ${found.length} passed (bounded another way, each with its reason)`);
process.exitCode = failed ? 1 : 0;
