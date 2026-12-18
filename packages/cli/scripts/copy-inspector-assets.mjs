import { copyFileSync, mkdirSync } from 'node:fs';

const destination = new URL('../dist/web/static/', import.meta.url);
mkdirSync(destination, { recursive: true });
for (const name of ['inspector.html', 'inspector.js', 'style.css']) {
  copyFileSync(new URL(`../src/web/static/${name}`, import.meta.url), new URL(name, destination));
}
