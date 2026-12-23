import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { resolveLibreclinicaApiRoot } from './workspace-paths';

export interface TableEntry {
  table: string;
  /** The file that declares the table, relative to the API checkout. */
  sourceFile: string;
}

/** The module the API runs at start-up: the ordered list of migrations, most of them imported. */
const STARTUP_SCHEMA = 'src/config/migrations.ts';

/** Lines and blocks that hold only a comment, in TypeScript and in SQL. */
const COMMENTS = /^[ \t]*(?:\/\/|--).*$|^[ \t]*\/\*[\s\S]*?\*\//gm;

/** The table name is optional, so that a declaration the collector cannot read is found as well. */
const DECLARATION = /\bCREATE\s+(?:UNLOGGED\s+|FOREIGN\s+)?TABLE\b(?:\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(?:(\w+)|\$\{(\w+)\})\s*\()?/gi;

/**
 * Every table the API's start-up declares, by name: in STARTUP_SCHEMA, in the modules of the checkout it
 * imports and in the SQL files they read; temporary tables are left out. A file, a table name or the name of
 * an SQL file that cannot be read is an error, so a shorter list never passes for the schema.
 */
export function collectMigrations(workspaceRoot: string): TableEntry[] {
  const sources = startupSources(resolveLibreclinicaApiRoot(workspaceRoot));
  const declaredIn = new Map<string, string>();
  for (const [sourceFile, text] of sources) {
    for (const { 1: name, 2: placeholder, index } of text.matchAll(DECLARATION)) {
      if (!name && !placeholder) {
        throw new Error(`${sourceFile} declares a table in a form the collector cannot read: ${text.slice(index, index + 80).replace(/\s+/g, ' ')}`);
      }
      for (const table of name ? [name.toLowerCase()] : passedNames(placeholder, sourceFile, sources)) {
        if (!declaredIn.has(table)) declaredIn.set(table, sourceFile);
      }
    }
  }
  return [...declaredIn].sort(([a], [b]) => a.localeCompare(b)).map(([table, sourceFile]) => ({ table, sourceFile }));
}

/** The text, without comments, of every file the start-up schema consists of, by its path in the API checkout. */
function startupSources(apiRoot: string): Map<string, string> {
  const sources = new Map<string, string>();
  const pending = [STARTUP_SCHEMA];
  for (const file of pending) {
    if (sources.has(file)) continue;
    const text = fs.readFileSync(path.join(apiRoot, file), 'utf-8').replace(COMMENTS, '');
    sources.set(file, text);
    if (!file.endsWith('.ts')) continue;
    const folder = path.posix.dirname(file);
    for (const { fileName } of ts.preProcessFile(text).importedFiles) {
      if (fileName.startsWith('.')) pending.push(importedFile(apiRoot, path.posix.join(folder, fileName)));
    }
    const sqlFiles = [...text.matchAll(/\b(?:join|resolve)\(\s*__dirname\s*,([^)]*\.sql['"])\s*\)/g)];
    if (sqlFiles.length !== [...text.matchAll(/\.sql['"`]/g)].length) throw new Error(`${file} names an SQL file in a form the collector cannot read`);
    for (const [, parts] of sqlFiles) {
      pending.push(path.posix.join(folder, ...[...parts.matchAll(/['"]([^'"]+)['"]/g)].map(part => part[1])));
    }
  }
  return sources;
}

/** The file an import names: a module, a folder's index, or a data file with its extension. */
function importedFile(apiRoot: string, specifier: string): string {
  const candidates = [`${specifier}.ts`, `${specifier}/index.ts`, specifier];
  return candidates.find(file => fs.existsSync(path.join(apiRoot, file))) ?? candidates[0];
}

/** The names of a table declared as `CREATE TABLE ${key} (`: every call of a function the declaring module
 * exports passes one under that key, as a string constant of the calling module. */
function passedNames(key: string, declaring: string, sources: Map<string, string>): string[] {
  const names: string[] = [];
  for (const [, maker] of sources.get(declaring)!.matchAll(/\bexport function (\w+)/g)) {
    const calls = new RegExp(`(?<!function )\\b${maker}\\((?:\\{[^{}]*?\\b${key}:\\s*(\\w+))?`, 'g');
    for (const [caller, text] of sources) {
      for (const [, constant] of text.matchAll(calls)) {
        const name = constant && new RegExp(`\\bconst ${constant}\\s*=\\s*'(\\w+)'`).exec(text)?.[1];
        if (!name) throw new Error(`${caller} calls ${maker} without a table name the source states`);
        names.push(name);
      }
    }
  }
  if (names.length === 0) throw new Error(`${declaring} declares a table that no caller names`);
  return names;
}
