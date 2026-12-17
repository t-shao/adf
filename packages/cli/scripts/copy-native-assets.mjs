import { copyFileSync, mkdirSync } from 'node:fs';

const destination = new URL('../dist/web/static/', import.meta.url);
mkdirSync(destination, { recursive: true });
for (const name of ['native.html', 'native.js', 'style.css']) {
  copyFileSync(new URL(`../src/web/static/${name}`, import.meta.url), new URL(name, destination));
}
