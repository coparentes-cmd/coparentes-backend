#!/usr/bin/env node
/**
 * Stage 5e: fail if the newest migration SQL contains anything other than
 * CREATE TABLE / CREATE INDEX / CREATE UNIQUE INDEX / ADD CONSTRAINT
 * (comments and blank lines allowed).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(root, 'prisma', 'migrations');

const allowed =
  /^\s*(--.*)?$|^\s*CREATE\s+TABLE\b|^\s*CREATE\s+(UNIQUE\s+)?INDEX\b|^\s*ALTER\s+TABLE\b.+\bADD\s+CONSTRAINT\b/i;

function main() {
  const dirs = readdirSync(migrationsDir)
    .filter((name) => {
      const full = path.join(migrationsDir, name);
      return statSync(full).isDirectory() && name !== 'migration_lock.toml';
    })
    .sort();

  const targetName = process.argv[2] || dirs[dirs.length - 1];
  const sqlPath = path.join(migrationsDir, targetName, 'migration.sql');
  const sql = readFileSync(sqlPath, 'utf8');
  const lines = sql.split(/\r?\n/);

  const forbidden =
    /\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+\w|ALTER\s+TABLE\b.*\bDROP|ALTER\s+TABLE\b.*\bALTER\s+COLUMN|ALTER\s+TABLE\b.*\bRENAME)\b/i;

  const bad = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (line.trim().startsWith('--')) continue;
    if (forbidden.test(line)) {
      bad.push({ line: i + 1, text: line });
      continue;
    }
    // Allow CREATE TABLE / INDEX / ADD CONSTRAINT and their continuation lines
    // (column defs, `);`, FOREIGN KEY clauses, etc.)
    if (
      allowed.test(line) ||
      /^\s+/.test(line) ||
      /^\s*\);?\s*$/.test(line) ||
      /^\s*CONSTRAINT\b/i.test(line)
    ) {
      continue;
    }
    bad.push({ line: i + 1, text: line });
  }

  if (bad.length > 0) {
    console.error(`Migration whitelist FAILED for ${targetName}:`);
    for (const b of bad) {
      console.error(`  L${b.line}: ${b.text}`);
    }
    process.exit(1);
  }

  console.log(`Migration whitelist OK: ${targetName}`);
}

main();
