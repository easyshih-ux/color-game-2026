// Builds the public site into _site/ from an explicit whitelist.
// Only the pages listed below, the files they reference, and EXTRA_FILES are published.
// Answer sheets, test pages, development records and maintenance scripts stay out.
// Usage: node scripts/build-site.mjs [outputDir]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, process.argv[2] ?? '_site');

// Pages students and teachers open. Keep this list in step with optimize_game_images.py.
export const PAGES = Object.freeze([
  'index.html',
  'opening.html',
  'hue-intro.html', 'index01.html', 'hue-password.html',
  'brightness-intro.html', 'index02.html', 'brightness-password.html',
  'chroma-intro.html', 'index03.html', 'chroma-password.html',
  'elements-intro.html', 'elements-password.html',
  'evaluation new0618.html', 'final-ending.html',
  'teacher-checkpoints.html',
  'teacher.html'
]);

// Files that pages reach by absolute URL (social preview) or that the deploy step generates.
export const EXTRA_FILES = Object.freeze([
  'social-preview.png',
  'QR/學生版.png',
  'QR/教師版.png',
  // 教師後台以 import 載入的模組（build 只追蹤 HTML 內的引用）。
  'teacher/lab/academic-year.js',
  'teacher/lab/academic-year-service.js',
  'teacher/lab/class-config-service.js',
  'teacher/lab/classroom-config.js',
  'teacher/lab/teacher-application-service.js'
]);

// Never published, even if a page were to reference them.
const BLOCKED = [/\.xlsx$/i, /\.docx$/i, /\.md$/i, /\.ps1$/i, /\.py$/i, /^test\.html$/i, /^\.github\//, /^scripts\//, /^dev\//];

const ASSET = String.raw`\.(?:png|webp|jpe?g|gif|mp4|webm|js|css)`;
// Quoted references may contain spaces and brackets, e.g. "解謎圖片/色相/part1/色相驗證 (1).png".
const QUOTED_REFERENCE = new RegExp(String.raw`["']([^"'<>\n]+?${ASSET})["']`, 'gi');
const CSS_URL_REFERENCE = new RegExp(String.raw`url\(\s*["']?([^"'()<>\n]+?${ASSET})["']?\s*\)`, 'gi');

export function referencedFiles(html) {
  const found = new Set();
  const matches = [...html.matchAll(QUOTED_REFERENCE), ...html.matchAll(CSS_URL_REFERENCE)];
  for (const match of matches) {
    const reference = match[1].trim();
    if (/^(?:[a-z]+:|\/\/|data:)/i.test(reference) || reference.includes('${')) continue;
    found.add(normalize(decodeURI(reference.split(/[?#]/)[0])).replace(/\\/g, '/'));
  }
  return [...found];
}

function isBlocked(path) {
  return BLOCKED.some((pattern) => pattern.test(path));
}

export function collectSiteFiles() {
  const files = new Set();
  const missing = [];
  for (const page of PAGES) {
    files.add(page);
    for (const reference of referencedFiles(readFileSync(join(ROOT, page), 'utf8'))) {
      if (existsSync(join(ROOT, reference))) files.add(reference);
      else missing.push(`${page} -> ${reference}`);
    }
  }
  for (const extra of EXTRA_FILES) if (existsSync(join(ROOT, extra))) files.add(extra);
  return { files: [...files].filter((file) => !isBlocked(file)).sort(), missing };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { files, missing } = collectSiteFiles();
  if (missing.length) {
    console.error(`Missing referenced files:\n${missing.join('\n')}`);
    process.exit(1);
  }
  rmSync(OUT, { recursive: true, force: true });
  for (const file of files) {
    const target = join(OUT, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(ROOT, file), target);
  }
  console.log(`site files=${files.length} -> ${OUT}`);
}
