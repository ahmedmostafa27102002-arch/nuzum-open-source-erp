const fs = require('fs');

const files = [
  'C:/Users/POP/OneDrive/Desktop/Nuzum_ERP_v4_release_2/frontend/dist/index.html',
  'C:/Users/POP/OneDrive/Desktop/Nuzum_ERP_v4_release_2/frontend/dist/website.html',
  'C:/Users/POP/OneDrive/Desktop/Nuzum_ERP_v4_release_2/frontend/dist/deck.html',
  'C:/Users/POP/OneDrive/Desktop/Nuzum_ERP_v4_release_2/backend/public/index.html',
  'C:/Users/POP/OneDrive/Desktop/Nuzum_ERP_v4_release_2/backend/public/website.html',
];

let totalViolations = 0;

for (const file of files) {
  if (!fs.existsSync(file)) continue;
  const content = fs.readFileSync(file, 'utf8');
  // Match on* handlers
  const inlineHandlers = content.match(/\bon[a-z]+\s*=\s*['"][^'"]+['"]/gi) || [];
  // Match style= attributes
  const inlineStyles = content.match(/\bstyle\s*=\s*['"][^'"]+['"]/gi) || [];
  console.log(`${file}:`);
  console.log(`  Inline Handlers (on*): ${inlineHandlers.length}`);
  console.log(`  Inline Styles (style="..."): ${inlineStyles.length}`);
  if (inlineHandlers.length > 0) {
    console.log('    Handlers found:', inlineHandlers.slice(0, 5));
    totalViolations += inlineHandlers.length;
  }
  if (inlineStyles.length > 0) {
    console.log('    Styles found:', inlineStyles.slice(0, 5));
    totalViolations += inlineStyles.length;
  }
}

console.log(`\nTOTAL INLINE CSP HAZARDS: ${totalViolations}`);
