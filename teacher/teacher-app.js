// 色彩學 2.0 教師後台。
// 教師登入、授權審核、學年度與班級設定沿用「形式原理視覺實驗室」模組（teacher/lab/，原封不動複製）；
// 學習進度、任務密碼為色彩學新增功能。資料權限由 firestore.rules 把關，本頁只負責畫面。
import { normalizeAcademicYear } from './lab/academic-year.js?v=v2-d3-1';
import { createAcademicYear, listAcademicYears, loadActiveAcademicYear, switchActiveAcademicYear } from './lab/academic-year-service.js?v=v2-d3-1-1';
import { buildClassConfigKey, loadClassConfigs, saveClassConfig, seatsForMaximum } from './lab/class-config-service.js?v=v2-d3-1';
import { loadTeacherApplication, loadTeacherReviewData, reviewTeacherAccess, submitTeacherApplication, verifyAdminAuthorization } from './lab/teacher-application-service.js';

const SDK = '12.18.0';
const STAGES = [['hue', '色相'], ['brightness', '明度'], ['chroma', '彩度']];
const UNITS = [['hue', '色相'], ['brightness', '明度'], ['chroma', '彩度'], ['elements', '三屬性綜合挑戰']];
const STATUS = ['未開始', '學習中', '教材完成', '闖關完成'];
const CHECKPOINT_LABEL = { Started: '開始學習', MaterialDone: '教材完成', GameDone: '闖關完成' };
const OVERLAP_WINDOW_MS = 50 * 60 * 1000; // 未按結束使用的小組歷程，以開始後 50 分鐘（約一節課）判斷是否重疊

const $ = (selector) => document.querySelector(selector);
const show = (id) => ['loadingPanel', 'unavailablePanel', 'loginPanel', 'pendingPanel', 'mainPanel']
  .forEach((name) => { $(`#${name}`).hidden = name !== id; });
const cell = (text) => Object.assign(document.createElement('td'), { textContent: text ?? '' });
const button = (text, onclick, className = '') => Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick, className });
const timeText = (value) => (value?.toDate ? value.toDate().toLocaleString('zh-TW', { hour12: false }) : '');
const seatText = (seats) => (Array.isArray(seats) ? seats.map((seat) => String(seat).padStart(2, '0')).join('、') : '');
const randomCode = () => String(window.crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0');

function setMessage(id, text, ok = false) {
  const element = $(id);
  element.textContent = text;
  element.className = `message ${ok ? 'ok' : 'warn'}`;
}

function errorText(error) {
  if (error?.code === 'permission-denied') return '沒有權限執行這個動作，或資料格式不正確。';
  if (error?.code === 'unavailable') return '目前無法連線，請稍後再試。';
  return error?.message || '操作失敗，請稍後再試。';
}

// ---- Firebase 連線（教師使用獨立的 app，關閉分頁即登出） ----
let client = null;
let currentUser = null;
let isAdmin = false;
let activeYear = '';

async function createClient(config) {
  const [appSdk, authSdk, fs] = await Promise.all(['app', 'auth', 'firestore']
    .map((name) => import(`https://www.gstatic.com/firebasejs/${SDK}/firebase-${name}.js`)));
  const { emulator, ...appConfig } = config;
  const app = appSdk.initializeApp(appConfig, 'teacher');
  const auth = authSdk.getAuth(app);
  const db = fs.getFirestore(app);
  /* @local-only:start */
  if (emulator) {
    authSdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    fs.connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  /* @local-only:end */
  await authSdk.setPersistence(auth, authSdk.browserSessionPersistence);
  const googleProvider = new authSdk.GoogleAuthProvider();
  googleProvider.setCustomParameters({ prompt: 'select_account' });
  return { ...fs, ...authSdk, emulator, app, auth, db, googleProvider };
}

async function hasTeacherAccess() {
  try {
    await client.getCountFromServer(client.query(client.collection(client.db, 'studentProgress'), client.limit(1)));
    return true;
  } catch (error) {
    if (error?.code === 'permission-denied') return false;
    throw error;
  }
}

async function onSignedIn(user) {
  currentUser = user;
  $('#userLabel').textContent = user.displayName || user.email || '';
  $('#signOutButton').hidden = false;
  show('loadingPanel');
  if (!(await hasTeacherAccess())) {
    const application = await loadTeacherApplication(client, user.uid).catch(() => null);
    if (!application) {
      await submitTeacherApplication(client, user).catch(() => null);
      $('#pendingText').textContent = '已送出教師權限申請，請等待管理員核准後重新登入。';
    } else {
      $('#pendingText').textContent = {
        pending: '教師權限申請審核中，請等待管理員核准後重新登入。',
        rejected: '教師權限申請未通過，如有疑問請聯絡管理員。',
        revoked: '教師權限已停用，如有疑問請聯絡管理員。',
        approved: '教師權限資料不一致，請聯絡管理員。'
      }[application.status];
    }
    show('pendingPanel');
    return;
  }
  isAdmin = await verifyAdminAuthorization(client).catch(() => false);
  $('#reviewTabButton').hidden = !isAdmin;
  await refreshYears();
  show('mainPanel');
  await loadPasswords();
  await loadClassTable();
}

// ---- 分頁 ----
document.querySelectorAll('nav.tabs [data-tab]').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('nav.tabs [data-tab]').forEach((item) => item.setAttribute('aria-selected', String(item === tab)));
  document.querySelectorAll('[id^="tab-"]').forEach((panel) => { panel.hidden = panel.id !== `tab-${tab.dataset.tab}`; });
  if (tab.dataset.tab === 'review') loadReview();
}));

$('#openCheckpoints').addEventListener('click', () => {
  window.ColorLearning.enableTeacherPreview();
  window.location.href = 'teacher-checkpoints.html';
});

// ---- 學年度與班級 ----
let years = [];
async function refreshYears() {
  const active = await loadActiveAcademicYear(client);
  activeYear = active.academicYear || '';
  years = (await listAcademicYears(client, activeYear)).years;
  if (activeYear && !years.some((item) => item.academicYear === activeYear)) years.unshift({ academicYear: activeYear, status: 'active' });
  $('#activeYearLabel').textContent = activeYear ? `${activeYear} 學年度` : '尚未設定';
  for (const id of ['#progressYear', '#passwordYear', '#classYear', '#worksYear']) {
    const select = $(id);
    const previous = select.value;
    select.replaceChildren(...years.map((item) => new Option(`${item.academicYear}${item.academicYear === activeYear ? '（使用中）' : ''}`, item.academicYear)));
    select.value = years.some((item) => item.academicYear === previous) ? previous : activeYear;
  }
  const body = $('#yearTable tbody');
  body.replaceChildren(...years.map((item) => {
    const row = document.createElement('tr');
    row.append(cell(item.academicYear), cell(item.academicYear === activeYear ? '學生使用中' : '已封存'));
    const action = document.createElement('td');
    if (item.academicYear !== activeYear) {
      action.append(button('切換為使用中', async () => {
        if (!window.confirm(`確定讓學生改用 ${item.academicYear} 學年度嗎？\n${activeYear} 學年度的資料會完整保留。`)) return;
        try {
          await switchActiveAcademicYear(client, item.academicYear, activeYear);
          await refreshYears();
          await Promise.all([loadClasses(), loadPasswords(), loadClassTable()]);
          setMessage('#yearMessage', `學生已改用 ${item.academicYear} 學年度。`, true);
        } catch (error) {
          setMessage('#yearMessage', errorText(error));
        }
      }));
    }
    row.append(action);
    return row;
  }));
  await loadClasses();
}

let classesByYear = new Map();
async function classesOf(year) {
  if (!classesByYear.has(year)) {
    const result = await loadClassConfigs(client, year, [], { allowLegacyFallback: false });
    classesByYear.set(year, result.configs || []);
  }
  return classesByYear.get(year);
}

async function loadClasses() {
  classesByYear = new Map();
  const progressClasses = await classesOf($('#progressYear').value);
  $('#progressClass').replaceChildren(...progressClasses.map((item) => new Option(`${item.classId}${item.active ? '' : '（未開放）'}`, item.classId)));
  const worksClasses = await classesOf($('#worksYear').value);
  $('#worksClass').replaceChildren(...worksClasses.map((item) => new Option(`${item.classId} 班${item.active ? '' : '（未開放）'}`, item.classId)));
  const passwordClasses = await classesOf($('#passwordYear').value);
  $('#overrideClass').replaceChildren(...passwordClasses.map((item) => new Option(`${item.classId} 班`, item.classId)));
}

$('#progressYear').addEventListener('change', loadClasses);
$('#worksYear').addEventListener('change', loadClasses);
$('#classYear').addEventListener('change', loadClassTable);

$('#createYear').addEventListener('click', async () => {
  try {
    const year = normalizeAcademicYear($('#newYear').value);
    const result = await createAcademicYear(client, year, { copyFrom: $('#copyClasses').checked && activeYear ? activeYear : null });
    $('#newYear').value = '';
    await refreshYears();
    setMessage('#yearMessage', `已新增 ${result.academicYear} 學年度（沿用 ${result.copiedClassCount} 個班級）。三道任務密碼皆為未設定。`, true);
  } catch (error) {
    setMessage('#yearMessage', errorText(error));
  }
});

async function loadClassTable() {
  const year = $('#classYear').value;
  if (!year) return;
  classesByYear.delete(year);
  const classes = await classesOf(year);
  $('#classTable tbody').replaceChildren(...classes.map((item) => {
    const row = document.createElement('tr');
    const active = Object.assign(document.createElement('input'), { type: 'checkbox', checked: item.active });
    const maxSeat = Object.assign(document.createElement('input'), { type: 'number', min: 1, max: 200, value: Math.max(...item.validSeatNumbers, 0) });
    const activeCell = document.createElement('td');
    const seatCell = document.createElement('td');
    activeCell.append(active);
    seatCell.append(maxSeat);
    const action = document.createElement('td');
    action.append(button('儲存', async () => {
      try {
        const previousMax = Math.max(...item.validSeatNumbers, 0);
        const seats = seatsForMaximum(maxSeat.value, item.validSeatNumbers, previousMax);
        await saveClassConfig(client, { classId: item.classId, active: active.checked, validSeatNumbers: seats }, year);
        await loadClassTable();
        await loadClasses();
        setMessage('#yearMessage', `${year} 學年度 ${item.classId} 班已更新。`, true);
      } catch (error) {
        setMessage('#yearMessage', errorText(error));
      }
    }));
    row.append(cell(item.classId), activeCell, seatCell, action);
    return row;
  }));
}

$('#addClass').addEventListener('click', async () => {
  const year = $('#classYear').value;
  const classId = $('#newClassId').value.trim();
  try {
    if (!buildClassConfigKey(year, classId)) throw new TypeError('班級必須是 3 位數字。');
    if ((await classesOf(year)).some((item) => item.classId === classId)) throw new TypeError(`${classId} 班已存在。`);
    await saveClassConfig(client, { classId, active: true, validSeatNumbers: seatsForMaximum($('#newClassMax').value) }, year);
    $('#newClassId').value = '';
    await loadClassTable();
    await loadClasses();
    setMessage('#yearMessage', `已新增 ${classId} 班。`, true);
  } catch (error) {
    setMessage('#yearMessage', errorText(error));
  }
});

// ---- 任務密碼 ----
let passwords = [];
const passwordId = (year, scope, stage) => `${year}_${scope}_${stage}`;
const stageName = (stage) => STAGES.find(([id]) => id === stage)?.[1] || stage;

async function savePassword(year, scope, stage, code, enabled) {
  if (!/^\d{4}$/.test(code)) throw new TypeError('任務密碼必須是 4 位數字。');
  await client.setDoc(client.doc(client.db, 'taskPasswords', passwordId(year, scope, stage)), {
    academicYear: year, scope, stage, code, enabled, updatedAt: client.serverTimestamp(), updatedBy: currentUser.uid
  });
}

const batchDialog = $('#batchDialog');
function askBatch(text) {
  $('#batchText').textContent = text;
  return new Promise((resolve) => {
    batchDialog.querySelectorAll('button').forEach((item) => { item.onclick = () => { batchDialog.close(); resolve(item.value); }; });
    batchDialog.showModal();
  });
}

async function loadPasswords() {
  const year = $('#passwordYear').value;
  if (!year) return;
  const snapshot = await client.getDocs(client.query(client.collection(client.db, 'taskPasswords'), client.where('academicYear', '==', year)));
  passwords = snapshot.docs.map((item) => item.data());
  $('#passwordCards').replaceChildren(...STAGES.map(([stage, label]) => {
    const saved = passwords.find((item) => item.scope === 'all' && item.stage === stage);
    const card = Object.assign(document.createElement('div'), { className: 'card' });
    const status = !saved ? ['未設定（未開啟）', 's0'] : saved.enabled ? ['已開啟', 's3'] : ['已停用', 's1'];
    const code = Object.assign(document.createElement('input'), { type: 'text', inputMode: 'numeric', maxLength: 4, value: saved?.code || '', placeholder: '----' });
    code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 4); });
    const enabled = Object.assign(document.createElement('input'), { type: 'checkbox', checked: saved ? saved.enabled : true });
    const enabledLabel = document.createElement('label');
    enabledLabel.append(enabled, ' 開啟這道任務');
    const overrides = passwords.filter((item) => item.scope !== 'all' && item.stage === stage);
    const heading = document.createElement('h3');
    heading.textContent = `${label}任務 `;
    heading.append(Object.assign(document.createElement('span'), { className: `status ${status[1]}`, textContent: status[0] }));
    const meta = Object.assign(document.createElement('p'), { className: 'note',
      textContent: `${saved ? `最後修改：${timeText(saved.updatedAt)}` : '尚未設定'}${overrides.length ? `｜另有 ${overrides.length} 個班級特殊設定` : ''}` });
    const row1 = Object.assign(document.createElement('div'), { className: 'row' });
    row1.append(code, button('自動產生', () => { code.value = randomCode(); }));
    const row2 = Object.assign(document.createElement('div'), { className: 'row' });
    row2.append(enabledLabel);
    const save = button('儲存全部班級設定', async () => {
      try {
        if (!/^\d{4}$/.test(code.value)) throw new TypeError('任務密碼必須是 4 位數字。');
        let replaceOverrides = false;
        if (overrides.length) {
          const choice = await askBatch(`${year} 學年度的${label}任務，有 ${overrides.length} 個班級（${overrides.map((item) => item.scope).join('、')}）使用特殊設定。要保留這些班級的特殊設定，還是一併改成這次的統一設定？`);
          if (choice === 'cancel') return;
          replaceOverrides = choice === 'replace';
        }
        await savePassword(year, 'all', stage, code.value, enabled.checked);
        if (replaceOverrides) {
          const batch = client.writeBatch(client.db);
          overrides.forEach((item) => batch.delete(client.doc(client.db, 'taskPasswords', passwordId(year, item.scope, stage))));
          await batch.commit();
        }
        await loadPasswords();
        setMessage('#passwordMessage', `${year} 學年度${label}任務已更新${replaceOverrides ? '，班級特殊設定已移除' : ''}，立即生效。`, true);
      } catch (error) {
        setMessage('#passwordMessage', errorText(error));
      }
    }, 'primary');
    card.append(heading, meta, row1, row2, save);
    return card;
  }));
  const overrides = passwords.filter((item) => item.scope !== 'all')
    .sort((a, b) => a.scope.localeCompare(b.scope) || STAGES.findIndex(([id]) => id === a.stage) - STAGES.findIndex(([id]) => id === b.stage));
  $('#overrideTable tbody').replaceChildren(...overrides.map((item) => {
    const row = document.createElement('tr');
    const actions = document.createElement('td');
    actions.append(
      button(item.enabled ? '停用' : '啟用', async () => {
        try {
          await savePassword(year, item.scope, item.stage, item.code, !item.enabled);
          await loadPasswords();
        } catch (error) {
          setMessage('#passwordMessage', errorText(error));
        }
      }),
      ' ',
      button('刪除（改用全部班級設定）', async () => {
        if (!window.confirm(`刪除 ${item.scope} 班${stageName(item.stage)}任務的特殊設定，改用全部班級設定？`)) return;
        try {
          await client.deleteDoc(client.doc(client.db, 'taskPasswords', passwordId(year, item.scope, item.stage)));
          await loadPasswords();
        } catch (error) {
          setMessage('#passwordMessage', errorText(error));
        }
      }, 'danger')
    );
    row.append(cell(`${item.scope} 班`), cell(stageName(item.stage)), cell(item.code), cell(item.enabled ? '開啟' : '停用'), cell(timeText(item.updatedAt)), actions);
    return row;
  }));
}

$('#overrideStage').replaceChildren(...STAGES.map(([id, label]) => new Option(`${label}任務`, id)));
$('#overrideCode').addEventListener('input', (event) => { event.target.value = event.target.value.replace(/\D/g, '').slice(0, 4); });
$('#overrideRandom').addEventListener('click', () => { $('#overrideCode').value = randomCode(); });
$('#passwordYear').addEventListener('change', async () => { await loadClasses(); await loadPasswords(); });
$('#overrideSave').addEventListener('click', async () => {
  const year = $('#passwordYear').value;
  const classId = $('#overrideClass').value;
  try {
    if (!classId) throw new TypeError('請先選擇班級。');
    await savePassword(year, classId, $('#overrideStage').value, $('#overrideCode').value, $('#overrideEnabled').checked);
    $('#overrideCode').value = '';
    await loadPasswords();
    setMessage('#passwordMessage', `${classId} 班${stageName($('#overrideStage').value)}任務特殊設定已儲存，立即生效。`, true);
  } catch (error) {
    setMessage('#passwordMessage', errorText(error));
  }
});

// ---- 學習進度 ----
let progressRows = [];
let progressContext = null;

function unitStatus(progress, unit) {
  if (progress?.[`${unit}GameDoneAt`]) return 3;
  if (progress?.[`${unit}MaterialDoneAt`]) return 2;
  if (progress?.[`${unit}StartedAt`]) return 1;
  return 0;
}

$('#loadProgress').addEventListener('click', async () => {
  const year = $('#progressYear').value;
  const classId = $('#progressClass').value;
  $('#studentDetail').hidden = true;
  $('#sessionTable').hidden = true;
  $('#resumeSection').hidden = true;
  if (!year || !classId) return setMessage('#progressMessage', '請先選擇學年度及班級。');
  setMessage('#progressMessage', '讀取中…', true);
  try {
    const snapshot = await client.getDocs(client.query(client.collection(client.db, 'studentProgress'),
      client.where('academicYear', '==', year), client.where('classId', '==', classId)));
    const byKey = new Map(snapshot.docs.map((item) => [item.id, item.data()]));
    const config = (await classesOf(year)).find((item) => item.classId === classId);
    const seats = new Set([...(config?.validSeatNumbers || []), ...[...byKey.values()].map((item) => Number(item.seatNo))]);
    progressContext = { year, classId };
    progressRows = [...seats].sort((a, b) => a - b).map((seat) => ({ seat, progress: byKey.get(`${year}-${classId}-${seat}`) || null }));
    $('#progressTable tbody').replaceChildren(...progressRows.map((item) => {
      const row = Object.assign(document.createElement('tr'), { className: 'clickable' });
      row.append(cell(String(item.seat).padStart(2, '0')));
      UNITS.forEach(([unit]) => {
        const level = unitStatus(item.progress, unit);
        const td = document.createElement('td');
        td.append(Object.assign(document.createElement('span'), { className: `status s${level}`, textContent: STATUS[level] }));
        row.append(td);
      });
      row.append(cell(timeText(item.progress?.lastActiveAt)));
      row.addEventListener('click', () => {
        document.querySelectorAll('#progressTable tr.selected').forEach((other) => other.classList.remove('selected'));
        row.classList.add('selected');
        showStudent(item);
      });
      return row;
    }));
    $('#progressTable').hidden = false;
    $('#exportProgress').disabled = false;
    $('#loadSessions').disabled = false;
    const counts = UNITS.map(([unit, label]) => `${label}闖關完成 ${progressRows.filter((item) => unitStatus(item.progress, unit) === 3).length} 人`);
    setMessage('#progressMessage', `${year} 學年度 ${classId} 班，共 ${progressRows.length} 位。${counts.join('，')}。`, true);
  } catch (error) {
    setMessage('#progressMessage', errorText(error));
  }
});

function showStudent(item) {
  const detail = $('#studentDetail');
  const title = document.createElement('h3');
  title.textContent = `${progressContext.classId} 班 ${String(item.seat).padStart(2, '0')} 號 學習紀錄`;
  const table = document.createElement('table');
  table.innerHTML = '<thead><tr><th>單元</th><th>紀錄點</th><th>時間（第一次）</th><th>當次合作組員</th></tr></thead>';
  const body = document.createElement('tbody');
  UNITS.forEach(([unit, label]) => Object.entries(CHECKPOINT_LABEL).forEach(([suffix, name]) => {
    if (unit === 'elements' && suffix === 'MaterialDone') return;
    const at = item.progress?.[`${unit}${suffix}At`];
    const row = document.createElement('tr');
    row.append(cell(label), cell(name), cell(at ? timeText(at) : '—'), cell(at ? `${seatText(item.progress[`${unit}${suffix}With`])} 號` : ''));
    body.append(row);
  }));
  table.append(body);
  detail.replaceChildren(title, table);
  detail.hidden = false;
}

$('#loadSessions').addEventListener('click', async () => {
  if (!progressContext) return;
  try {
    const snapshot = await client.getDocs(client.query(client.collection(client.db, 'groupSessions'),
      client.where('academicYear', '==', progressContext.year), client.where('classId', '==', progressContext.classId)));
    const sessions = snapshot.docs.map((item) => item.data())
      .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
    // 異常標示：同一位學生在時間重疊的兩個組別（未按結束使用的，以開始後 50 分鐘計）。
    const span = (s) => {
      const start = s.createdAt?.toMillis?.() || 0;
      return [start, s.endedAt?.toMillis?.() || start + OVERLAP_WINDOW_MS];
    };
    const overlapSeats = (session) => {
      const [start, end] = span(session);
      const seats = new Set();
      sessions.forEach((other) => {
        if (other === session) return;
        const [otherStart, otherEnd] = span(other);
        if (start < otherEnd && otherStart < end) (other.seats || []).forEach((seat) => { if ((session.seats || []).includes(seat)) seats.add(seat); });
      });
      return [...seats].sort((a, b) => a - b);
    };
    let flagged = 0;
    $('#sessionTable tbody').replaceChildren(...sessions.map((session) => {
      const done = [];
      UNITS.forEach(([unit, label]) => Object.entries(CHECKPOINT_LABEL).forEach(([suffix, name]) => {
        if (session[`${unit}${suffix}At`]) done.push(`${label}${name}`);
      }));
      const overlap = overlapSeats(session);
      const members = cell(`${seatText(session.seats)} 號`);
      if (overlap.length) {
        flagged += 1;
        members.append(Object.assign(document.createElement('div'), { className: 'overlap-flag', textContent: `⚠ ${seatText(overlap)} 號同時在其他組` }));
      }
      const row = document.createElement('tr');
      row.append(cell(timeText(session.createdAt)), members, cell(done.join('、') || '—'), cell(timeText(session.endedAt) || '（未按結束使用）'));
      return row;
    }));
    $('#sessionTable').hidden = false;
    await loadResume();
    if (!sessions.length) setMessage('#progressMessage', '這個班級目前沒有小組使用紀錄。');
    else if (flagged) setMessage('#progressMessage', `有 ${flagged} 筆小組歷程與其他組時間重疊（標示 ⚠），可能有學生同時在兩台 iPad 登記；學生紀錄以最先完成的那一組為準。`);
  } catch (error) {
    setMessage('#progressMessage', errorText(error));
  }
});

// ---- 小組續接進度與重設 ----
// groupProgress：每組（同一組員組合）完成到第幾個小關卡、驗收頁第 1 段是否通過。
// 重設：該任務的小關卡與驗收頁第 1 段歸零，重設次數加 1；學生端以舊次數送出的快取或待送資料會被安全規則拒絕。
const RESUME_UNITS = [['hue', '色相', 6], ['brightness', '明度', 4], ['chroma', '彩度', 4]];
const RESUME_SCOPE = {
  hue: '色相（6 個小關卡及色相驗收頁）',
  brightness: '明度（4 個小關卡及明度驗收頁）',
  chroma: '彩度（4 個小關卡及彩度驗收頁）',
  all: '全部任務：色相、明度、彩度（含各驗收頁）'
};
const resumeCount = (data, field, max) => {
  const value = Number(data?.[field]);
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : 0;
};

function resumeCell(data, unit, max) {
  const td = Object.assign(document.createElement('td'), { className: 'resume-cell' });
  const done = resumeCount(data, unit, max);
  td.append(document.createTextNode(`小關卡 ${done}/${max}`));
  const stage = resumeCount(data, `${unit}Password`, 1) ? '驗收頁：第 1 段已通過' : '驗收頁：第 1 段未通過';
  td.append(Object.assign(document.createElement('small'), { textContent: stage }));
  return td;
}

async function loadResume() {
  if (!progressContext) return;
  const { year, classId } = progressContext;
  const snapshot = await client.getDocs(client.query(client.collection(client.db, 'groupProgress'),
    client.where('academicYear', '==', year), client.where('classId', '==', classId)));
  const groups = snapshot.docs.map((item) => ({ id: item.id, data: item.data() }))
    .sort((a, b) => (a.data.seats || []).join(',').localeCompare((b.data.seats || []).join(','), 'en', { numeric: true }));
  $('#resumeTable tbody').replaceChildren(...groups.map((group) => {
    const row = document.createElement('tr');
    row.append(cell(group.data.classId), cell(`${seatText(group.data.seats)} 號`));
    RESUME_UNITS.forEach(([unit, , max]) => row.append(resumeCell(group.data, unit, max)));
    const updated = cell(timeText(group.data.updatedAt));
    if (group.data.resetAt) updated.append(Object.assign(document.createElement('small'), { textContent: `（${timeText(group.data.resetAt)} 重設）` }));
    row.append(updated);
    const actions = Object.assign(document.createElement('div'), { className: 'reset-actions' });
    [...RESUME_UNITS.map(([unit, label]) => [unit, `重設${label}`]), ['all', '重設全部任務']].forEach(([scope, text]) => {
      actions.append(button(text, () => resetResume(group, scope), 'danger'));
    });
    const td = document.createElement('td');
    td.append(actions);
    row.append(td);
    return row;
  }));
  $('#resumeTable').hidden = !groups.length;
  $('#resumeSection').hidden = false;
  if (!groups.length) setMessage('#resumeMessage', '這個班級目前沒有小組續接進度。', true);
  else setMessage('#resumeMessage', `共 ${groups.length} 組有續接進度。`, true);
}

async function resetResume(group, scope) {
  const { year } = progressContext;
  const target = `${year} 學年度 ${group.data.classId} 班 ${seatText(group.data.seats)} 號`;
  const units = scope === 'all' ? RESUME_UNITS.map(([unit]) => unit) : [scope];
  const restart = units.map((unit) => RESUME_UNITS.find(([key]) => key === unit)[1]).join('、');
  if (!window.confirm(`確定重設以下小組的續接進度？\n\n對象：${target}\n任務：${RESUME_SCOPE[scope]}\n\n重設後，這組下次進入${restart}任務會從第 1 關開始。\n不影響：個人學習紀錄、小組使用歷程、其他組別及其他任務。`)) return;
  try {
    const ref = client.doc(client.db, 'groupProgress', group.id);
    await client.runTransaction(client.db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error('找不到這組的續接進度，請重新載入。');
      const data = snapshot.data();
      const update = { resetBy: currentUser.uid, resetAt: client.serverTimestamp(), updatedAt: client.serverTimestamp() };
      units.forEach((unit) => {
        update[unit] = 0;
        update[`${unit}Password`] = 0;
        update[`${unit}Reset`] = (Number(data[`${unit}Reset`]) || 0) + 1;
      });
      transaction.update(ref, update);
    });
    await loadResume();
    setMessage('#resumeMessage', `已重設 ${target} 的${restart}續接進度。`, true);
  } catch (error) {
    setMessage('#resumeMessage', errorText(error));
  }
}

$('#exportProgress').addEventListener('click', () => {
  if (!progressContext) return;
  const header = ['學年度', '班級', '座號'];
  UNITS.forEach(([unit, label]) => {
    header.push(`${label}狀態`, `${label}開始學習`);
    if (unit !== 'elements') header.push(`${label}教材完成`);
    header.push(`${label}闖關完成`, `${label}闖關合作組員`);
  });
  header.push('最後活動');
  const lines = [header];
  progressRows.forEach(({ seat, progress }) => {
    const line = [progressContext.year, progressContext.classId, seat];
    UNITS.forEach(([unit]) => {
      line.push(STATUS[unitStatus(progress, unit)], timeText(progress?.[`${unit}StartedAt`]));
      if (unit !== 'elements') line.push(timeText(progress?.[`${unit}MaterialDoneAt`]));
      line.push(timeText(progress?.[`${unit}GameDoneAt`]), seatText(progress?.[`${unit}GameDoneWith`]));
    });
    line.push(timeText(progress?.lastActiveAt));
    lines.push(line);
  });
  const csv = '﻿' + lines.map((line) => line.map((value) => `"${String(value ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const link = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })),
    download: `色彩學學習紀錄_${progressContext.year}_${progressContext.classId}.csv`
  });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

// ---- 彩度作品集 ----
// chromaWorks：每組每一輪（彩度重設次數）一件；色彩以整數 HSL 儲存，畫面與下載圖片都由色彩數據即時重新繪製。
const WORK = window.ColorLearning.CHROMA_WORK;
const safeName = (text) => String(text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
let openWork = null;

function workThumb(cells) {
  const grid = Object.assign(document.createElement('div'), { className: 'work-thumb' });
  grid.style.gridTemplateColumns = `repeat(${WORK.cols}, 1fr)`;
  grid.append(...cells.map((value) => {
    const span = document.createElement('span');
    span.style.background = window.ColorLearning.chromaCellColor(value);
    return span;
  }));
  return grid;
}

async function loadWorks() {
  const year = $('#worksYear').value;
  const classId = $('#worksClass').value;
  $('#worksGrid').replaceChildren();
  if (!year || !classId) return;
  setMessage('#worksMessage', '讀取中…', true);
  try {
    const snapshot = await client.getDocs(client.query(client.collection(client.db, 'chromaWorks'),
      client.where('academicYear', '==', year), client.where('classId', '==', classId)));
    const works = snapshot.docs.map((item) => ({ id: item.id, data: item.data(), cells: window.ColorLearning.decodeChromaCells(item.data().cells) }))
      .filter((item) => item.cells);
    // 同一組有多個版本（教師重設彩度後重新繳交）時，重設次數最大的是最新版。
    const latest = new Map();
    works.forEach((item) => {
      const best = latest.get(item.data.groupId);
      if (!best || item.data.chromaReset > best.data.chromaReset) latest.set(item.data.groupId, item);
    });
    const versions = (groupId) => works.filter((item) => item.data.groupId === groupId).length;
    works.sort((a, b) => (a.data.seats || []).join(',').localeCompare((b.data.seats || []).join(','), 'en', { numeric: true })
      || b.data.chromaReset - a.data.chromaReset);
    $('#worksGrid').replaceChildren(...works.map((item) => {
      const isLatest = latest.get(item.data.groupId) === item;
      const many = versions(item.data.groupId) > 1;
      const card = Object.assign(document.createElement('button'), { type: 'button', className: `work-card${isLatest ? '' : ' older'}` });
      card.append(workThumb(item.cells));
      card.append(Object.assign(document.createElement('strong'), { textContent: item.data.title }));
      card.append(Object.assign(document.createElement('span'), { textContent: `${seatText(item.data.seats)} 號` }));
      card.append(Object.assign(document.createElement('small'), { textContent: `繳交時間：${timeText(item.data.submittedAt)}` }));
      if (many) card.append(Object.assign(document.createElement('span'), { className: 'work-tag', textContent: isLatest ? `最新版（第 ${item.data.chromaReset + 1} 次繳交）` : `重設前作品（第 ${item.data.chromaReset + 1} 次繳交）` }));
      card.addEventListener('click', () => showWork(item, year));
      return card;
    }));
    const groups = latest.size;
    setMessage('#worksMessage', works.length
      ? `${year} 學年度 ${classId} 班：已繳交 ${groups} 組作品${works.length > groups ? `（另有 ${works.length - groups} 件重設前的作品）` : ''}。`
      : `${year} 學年度 ${classId} 班目前沒有已繳交的作品。`, true);
  } catch (error) {
    setMessage('#worksMessage', errorText(error));
  }
}

function showWork(item, year) {
  openWork = { ...item, year };
  $('#workDialogTitle').textContent = item.data.title;
  $('#workDialogMeta').textContent = `${year} 學年度 ${item.data.classId} 班 ${seatText(item.data.seats)} 號｜繳交時間：${timeText(item.data.submittedAt)}`;
  $('#workDialogGrid').replaceChildren(...workThumb(item.cells).children);
  $('#workDialog').showModal();
}

// 下載圖片：依儲存的色彩數據在瀏覽器重新繪製（不需要另外存放圖片）。
function downloadWork(item) {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1600, height: 1060 });
  const ctx = canvas.getContext('2d');
  const font = '"Microsoft JhengHei", "Noto Sans TC", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#0f172a';
  ctx.font = `bold 60px ${font}`;
  ctx.fillText(item.data.title, 800, 100);
  ctx.fillStyle = '#475569';
  ctx.font = `32px ${font}`;
  ctx.fillText(`${item.year} 學年度 ${item.data.classId} 班 ${seatText(item.data.seats)} 號`, 800, 156);
  const size = 168;
  const gap = 12;
  const startX = (1600 - (WORK.cols * size + (WORK.cols - 1) * gap)) / 2;
  item.cells.forEach((value, index) => {
    const x = startX + (index % WORK.cols) * (size + gap);
    const y = 210 + Math.floor(index / WORK.cols) * (size + gap);
    ctx.fillStyle = window.ColorLearning.chromaCellColor(value);
    ctx.fillRect(x, y, size, size);
  });
  ctx.fillStyle = '#64748b';
  ctx.font = `24px ${font}`;
  ctx.fillText(`第三道封印｜彩度 第四關作品　繳交時間：${timeText(item.data.submittedAt)}`, 800, 1010);
  const link = Object.assign(document.createElement('a'), {
    href: canvas.toDataURL('image/png'),
    download: `${safeName(`${item.year}學年度_${item.data.classId}班_${seatText(item.data.seats).replace(/、/g, '-')}號_${item.data.title}`)}.png`
  });
  document.body.append(link);
  link.click();
  link.remove();
}

$('#loadWorks').addEventListener('click', loadWorks);
$('#workClose').addEventListener('click', () => $('#workDialog').close());
$('#workDownload').addEventListener('click', () => { if (openWork) downloadWork(openWork); });
$('#workDialog').addEventListener('click', (event) => { if (event.target === $('#workDialog')) $('#workDialog').close(); });

// ---- 教師審核（管理員） ----
async function loadReview() {
  if (!isAdmin) return;
  try {
    const { pending, teachers } = await loadTeacherReviewData(client);
    const review = (targetUid, action, label) => button(label, async () => {
      try {
        await reviewTeacherAccess(client, { targetUid, action });
        await loadReview();
        setMessage('#reviewMessage', '已更新教師權限。', true);
      } catch (error) {
        setMessage('#reviewMessage', errorText(error));
      }
    }, action === 'approved' ? 'primary' : 'danger');
    $('#pendingTable tbody').replaceChildren(...pending.map((item) => {
      const row = document.createElement('tr');
      const actions = document.createElement('td');
      actions.append(review(item.uid, 'approved', '核准'), ' ', review(item.uid, 'rejected', '不核准'));
      row.append(cell(item.displayName), cell(item.email), actions);
      return row;
    }));
    $('#teacherTable tbody').replaceChildren(...teachers.map((item) => {
      const row = document.createElement('tr');
      const actions = document.createElement('td');
      if (!item.isAdmin) actions.append(review(item.uid, 'revoked', '停用權限'));
      else actions.textContent = '管理員';
      row.append(cell(item.displayName), cell(item.email), actions);
      return row;
    }));
  } catch (error) {
    setMessage('#reviewMessage', errorText(error));
  }
}

// ---- 啟動 ----
async function start() {
  const config = window.ColorLearning?.firebaseAppConfig?.();
  if (!config) {
    show('unavailablePanel');
    return;
  }
  try {
    client = await createClient(config);
  } catch (error) {
    show('loginPanel');
    setMessage('#loginMessage', '目前無法連線到 Firebase，請稍後再試。');
    return;
  }
  /* @local-only:start */
  $('#emulatorLogin').hidden = !client.emulator;
  /* @local-only:end */
  $('#googleSignIn').addEventListener('click', async () => {
    try {
      await client.signInWithPopup(client.auth, client.googleProvider);
    } catch (error) {
      setMessage('#loginMessage', error?.code === 'auth/popup-blocked' ? '瀏覽器阻擋了登入視窗，請允許彈出式視窗後再試一次。'
        : error?.code === 'auth/popup-closed-by-user' ? '登入視窗已關閉，尚未完成登入。' : 'Google 登入目前無法使用，請稍後再試。');
    }
  });
  /* @local-only:start */
  // 本機模擬器測試登入（正式部署建置會移除）。
  $('#emulatorSignIn').addEventListener('click', async () => {
    const [sub, email, name] = $('#emulatorAccount').value.split('|');
    const credential = client.GoogleAuthProvider.credential(JSON.stringify({ sub, email, name, email_verified: true }));
    await client.signInWithCredential(client.auth, credential).catch((error) => setMessage('#loginMessage', errorText(error)));
  });
  /* @local-only:end */
  $('#signOutButton').addEventListener('click', async () => {
    window.ColorLearning.disableTeacherPreview();
    await client.signOut(client.auth);
    window.location.reload();
  });
  client.onAuthStateChanged(client.auth, (user) => {
    if (user && !user.isAnonymous) {
      onSignedIn(user).catch((error) => {
        show('loginPanel');
        setMessage('#loginMessage', errorText(error));
      });
    } else {
      window.ColorLearning.disableTeacherPreview();
      show('loginPanel');
    }
  });
}

start();
