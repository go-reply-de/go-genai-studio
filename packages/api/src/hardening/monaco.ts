import fs from 'fs';
import path from 'path';
import express from 'express';
import type { RequestHandler } from 'express';

/** Where the client loads the code editor from under strict browser egress. */
export const LOCAL_MONACO_ROUTE = '/assets/monaco/vs';

/**
 * The editor build the client package installs. Its exports map points every subpath into
 * esm/, so require.resolve cannot reach min/vs; the module search paths can.
 */
export function findMonacoVsDir(): string | null {
  for (const modules of require.resolve.paths('monaco-editor') ?? []) {
    const dir = path.join(modules, 'monaco-editor', 'min', 'vs');
    if (fs.existsSync(path.join(dir, 'loader.js'))) {
      return dir;
    }
  }
  return null;
}

/** Serves the editor from this origin, so the strict policy needs no CDN for it. */
export function createLocalMonaco(dir: string): RequestHandler {
  return express.static(dir, { index: false, fallthrough: false, maxAge: '1d' });
}
