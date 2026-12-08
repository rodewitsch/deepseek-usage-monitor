// Regenerates tools/preview-popup.html from src/popup/popup.html so the preview
// can never drift from the real markup.
// Run: node tools/sync-preview.cjs
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/popup/popup.html'), 'utf8');

const preview = source
  .replace(/href="popup\.css"/g, 'href="/src/popup/popup.css"')
  .replace(/src="\.\.\/\.\.\/icons\//g, 'src="/icons/')
  .replace(/src="popup\.js"/g, 'src="/tools/preview-popup.js"');

fs.writeFileSync(path.join(root, 'tools/preview-popup.html'), preview);
console.log('preview-popup.html synced from src/popup/popup.html');
