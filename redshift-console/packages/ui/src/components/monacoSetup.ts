/// <reference path="../vite-env.d.ts" />
/**
 * Self-hosted Monaco: bundled by Vite into a lazily loaded chunk instead of being fetched from a
 * public CDN at runtime (keeps a strict Content-Security-Policy, works on private networks and pins
 * the installed version). Only the editor core, the SQL grammar and the base editor worker are included.
 */
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/sql/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';

(self as unknown as { MonacoEnvironment: { getWorker: () => Worker } }).MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

export { monaco };
