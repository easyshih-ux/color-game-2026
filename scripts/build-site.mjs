// Builds the public site into _site/ from an explicit whitelist.
// Only the pages listed below, the files they reference, and EXTRA_FILES are published.
// Answer sheets, test pages, development records and maintenance scripts stay out.
//
// 正式部署建置（預設，GitHub Actions 使用）：
//   1. 移除 @local-only 標記之間的本機開發／測試程式（模擬資料、模擬器、模擬教師登入、舊版 Apps Script）。
//   2. 為共用程式檔加上內容版本標記（?v=），避免 iPad 使用舊快取。
//   3. 掃描部署檔案；發現不應公開的測試內容就停止建置（不產生可上傳的網站）。
// 本機測試建置（--local）：保留本機測試程式、不掃描，只供本機模擬器測試部署清單。
//
// Usage: node scripts/build-site.mjs [outputDir] [--local]
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const LOCAL_BUILD = ARGS.includes('--local');
const OUT = resolve(ROOT, ARGS.find((arg) => !arg.startsWith('--')) ?? '_site');

// Pages students and teachers open. Keep this list in step with optimize_game_images.py.
export const PAGES = Object.freeze([
  'index.html',
  'opening.html',
  'hue-intro.html', 'index01.html', 'hue-password.html',
  'brightness-intro.html', 'index02.html', 'brightness-password.html',
  'chroma-intro.html', 'index03.html', 'chroma-password.html',
  'elements-intro.html', 'elements-password.html',
  // 舊版作品評價頁（evaluation new0618.html）與結局頁（final-ending.html）不再發布；原始檔保留在儲存庫中。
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

// ---- 正式部署：移除本機專用程式 ----
const JS_BLOCK = /\/\* @local-only:start \*\/[\s\S]*?\/\* @local-only:end \*\//g;
const HTML_BLOCK = /<!-- @local-only:start -->[\s\S]*?<!-- @local-only:end -->/g;
const MARKER = /@local-only:(start|end)/g;

// 標記必須成對、依序出現（不可巢狀、不可缺漏）。
export function checkMarkers(text) {
  let open = false;
  for (const match of text.matchAll(MARKER)) {
    if ((match[1] === 'start') === open) return false;
    open = !open;
  }
  return !open;
}

export function stripLocalOnly(text) {
  return text.replace(HTML_BLOCK, '').replace(JS_BLOCK, '');
}

// ---- 正式部署：檔案版本標記 ----
const VERSIONED = ['color-learning.js', 'game-timer.js', 'teacher/teacher-app.js'];

function addVersions(text, versions) {
  return text.replace(/(<script\b[^>]*\bsrc=")([^"?#]+)(")/g, (all, head, src, tail) => (versions[src] ? `${head}${src}?v=${versions[src]}${tail}` : all));
}

// ---- 正式部署：掃描不應公開的內容 ----
export const FORBIDDEN = Object.freeze([
  ['本機專用標記', /@local-only/],
  ['模擬器專案代碼', /demo-color-game/],
  ['示範教師帳號', /teacher-demo|teacher-new@|example\.test/],
  ['模擬器連線', /connect(?:Auth|Firestore)Emulator/],
  ['本機位址', /127\.0\.0\.1|localhost/],
  ['本機後端切換', /colorGame2\.backendMode|backendOverride|get\(\s*["']backend["']\s*\)|[?&]backend=/],
  ['本機模擬資料', /MOCK_CONFIG|mockBackend|mockRecords/],
  ['模擬教師登入', /emulatorLogin|emulatorSignIn|模擬器測試登入/],
  ['模擬任務密碼', /(?<![#\w])(?:1111|2222|3333)(?![\w])/],
  ['舊版 Apps Script', /script\.google\.com|TEACHER_KEY|教師管理密碼/]
]);
const TEXT_FILE = /\.(?:html?|js|mjs|css|json|txt)$/i;

export function scanSite(dir) {
  const problems = [];
  const walk = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]));
  for (const path of walk(dir)) {
    const name = relative(dir, path).replace(/\\/g, '/');
    if (/^(?:evaluation|final-ending)/i.test(name)) problems.push(`${name}：不應發布的舊版頁面`);
    if (!TEXT_FILE.test(name)) continue;
    const text = readFileSync(path, 'utf8');
    for (const [label, pattern] of FORBIDDEN) {
      const match = text.match(pattern);
      if (match) problems.push(`${name}：${label}（「${match[0]}」）`);
    }
  }
  const learning = existsSync(join(dir, 'color-learning.js')) ? readFileSync(join(dir, 'color-learning.js'), 'utf8') : '';
  if (!/mode: "firebase"/.test(learning) || !/projectId: "ysjh-color-game"/.test(learning)) problems.push('color-learning.js：缺少正式 Firebase 設定（ysjh-color-game）');
  const home = existsSync(join(dir, 'index.html')) ? readFileSync(join(dir, 'index.html'), 'utf8') : '';
  if (!home.includes('Made by WenYi 2026')) problems.push('index.html：缺少製作署名');
  return problems;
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
  if (LOCAL_BUILD) {
    console.log(`site files=${files.length} -> ${OUT}（本機測試建置：保留本機測試程式，不可上線）`);
  } else {
    const textFiles = files.filter((file) => /\.(?:html?|js)$/i.test(file));
    const badMarkers = textFiles.filter((file) => !checkMarkers(readFileSync(join(OUT, file), 'utf8')));
    if (badMarkers.length) {
      rmSync(OUT, { recursive: true, force: true });
      console.error(`本機專用標記不成對，停止建置：\n${badMarkers.join('\n')}`);
      process.exit(1);
    }
    for (const file of textFiles) writeFileSync(join(OUT, file), stripLocalOnly(readFileSync(join(OUT, file), 'utf8')));
    const versions = Object.fromEntries(VERSIONED.filter((file) => existsSync(join(OUT, file)))
      .map((file) => [file, createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex').slice(0, 10)]));
    for (const file of files.filter((item) => /\.html?$/i.test(item))) writeFileSync(join(OUT, file), addVersions(readFileSync(join(OUT, file), 'utf8'), versions));
    const problems = scanSite(OUT);
    if (problems.length) {
      rmSync(OUT, { recursive: true, force: true });
      console.error(`正式部署檔案掃描未通過，停止建置（已刪除建置結果）：\n${problems.join('\n')}`);
      process.exit(1);
    }
    console.log(`site files=${files.length} -> ${OUT}（正式部署建置：已移除本機測試程式，掃描通過）`);
  }
}
