import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const destination = new URL('../dist/web/static/', import.meta.url);
mkdirSync(destination, { recursive: true });
const source = new URL('../src/web/static/', import.meta.url);
copyFileSync(new URL('inspector.html', source), new URL('inspector.html', destination));
const sheets = ['style.css', 'results.css', 'learning.css', 'tree.css', 'visuals.css'];
const styles = sheets.map(name => readFileSync(new URL(name, source), 'utf8'));
writeFileSync(new URL('style.css', destination), styles.join('\n'));
