// Copies .dev.vars.example to .dev.vars on first run so `npm run dev` works in mock mode.
import { copyFileSync, existsSync } from 'node:fs';

if (!existsSync('.dev.vars')) {
  copyFileSync('.dev.vars.example', '.dev.vars');
  console.log('Created .dev.vars from .dev.vars.example (fake values, mock mode).');
}
