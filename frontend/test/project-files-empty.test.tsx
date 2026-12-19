import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const vite = await createServer({ configFile: resolve(process.cwd(), 'frontend/vite.config.ts'), server: { middlewareMode: true }, appType: 'custom' });
const [{ FilesEmpty }, { FILE_GROUPS }] = await Promise.all([
  vite.ssrLoadModule('/src/features/files/FilesEmpty.tsx'),
  vite.ssrLoadModule('/src/features/files/files-model.ts')
]);
after(() => vite.close());

test('estado vazio apresenta os grupos e a ação de anexar', () => {
  const html = renderToStaticMarkup(createElement(FilesEmpty, { onUpload: () => undefined }));
  assert.match(html, /Nenhum arquivo ainda/);
  assert.match(html, /Anexar primeiro arquivo/);
  for (const group of FILE_GROUPS) assert.ok(html.includes(group.label), group.label);
});
