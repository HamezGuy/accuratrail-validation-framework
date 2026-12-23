import * as fs from 'fs';
import * as path from 'path';
import { globSync } from 'glob';
import { resolveLibreclinicaApiRoot } from './workspace-paths';

export interface RouteEntry {
  file: string;
  method: string;
  path: string;
}

/**
 * Reads the router calls of the .ts files in libreclinicaapi/src/routes/.
 * A call that names a list of paths gives one entry per path.
 */
export function collectRoutes(workspaceRoot: string): RouteEntry[] {
  const routesDir = path.join(resolveLibreclinicaApiRoot(workspaceRoot), 'src', 'routes');
  const entries: RouteEntry[] = [];
  for (const filePath of globSync(path.join(routesDir, '*.ts').replace(/\\/g, '/'))) {
    const calls = fs.readFileSync(filePath, 'utf-8')
      .matchAll(/router\.(get|post|put|patch|delete)\(\s*(\[[^\]]*\]|(['"`])[^'"`]+\3)\s*,/g);
    for (const [, method, paths] of calls) {
      for (const [, , routePath] of paths.matchAll(/(['"`])([^'"`]+)\1/g)) {
        entries.push({ file: path.basename(filePath), method, path: routePath });
      }
    }
  }
  return entries;
}
