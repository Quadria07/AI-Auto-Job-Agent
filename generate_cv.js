// generate_cv.js
// Standalone script to generate Quadri Adebisi's default CV as a PDF.
// Usage: node generate_cv.js
// Output: data/cv/Quadri_Adebisi_CV.pdf

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateCvPdf } from './apply/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const profile = JSON.parse(readFileSync(path.join(__dirname, 'profile.json'), 'utf8'));
const outPath = path.join(__dirname, 'data', 'cv', 'Quadri_Adebisi_CV.pdf');

async function run() {
  console.log(`Writing PDF to: ${outPath}`);
  await generateCvPdf(profile.masterCV, outPath);
  console.log('\n✅  CV generated successfully!');
  console.log(`📄  Saved to: ${outPath}`);
}

run().catch(err => {
  console.error('❌  Failed:', err.message);
  process.exit(1);
});
