// 色彩學 2.0：跨網頁共用的學生身分及學習紀錄模組（Phase 3B，本機模擬版）
//
// 每個頁面只要在 <head> 載入本檔即可。這份模組負責：
//   1. 組員身分：班級＋組員座號（預設兩人，可 1～3 人，同班），存在這台 iPad 的瀏覽器中。
//   2. 任務密碼：三道封印各自需要老師設定的開啟密碼；通過後只對「目前這一組」有效。
//   3. 進入檢查：未登記組員或未輸入該任務密碼，直接打開單元網址會被帶回首頁。
//   4. 學習紀錄：開始學習（start）、教材學習完成（materialDone）、遊戲闖關完成（gameDone）。
//
// 身分規則沿用「形式原理視覺實驗室」：學年度＋三位數班級＋座號，studentKey = 學年度-班級-座號。
// 本階段的班級設定、任務密碼與紀錄都是「本機模擬資料」，只存在這台裝置的 localStorage；
// 下一階段只需把 mockBackend 換成 Firebase 版本，頁面上的呼叫方式不變。
(() => {
  "use strict";

  const STORAGE = Object.freeze({
    group: "colorGame2.currentGroup.v1",
    unlocks: "colorGame2.taskUnlocks.v1",
    records: "colorGame2.mockRecords.v1",
    teacherPreview: "colorGame2.teacherPreview.v1"
  });

  // 三道封印（首頁 data-stage）與綜合挑戰。
  const UNITS = Object.freeze({
    hue: "色相",
    brightness: "明度",
    chroma: "彩度",
    elements: "三屬性綜合挑戰"
  });
  const CHECKPOINTS = Object.freeze({
    start: "開始學習",
    materialDone: "教材學習完成",
    gameDone: "遊戲闖關完成"
  });
  const TASK_STAGES = Object.freeze(["hue", "brightness", "chroma"]);
  const MIN_MEMBERS = 1;
  const MAX_MEMBERS = 3;
  const DEFAULT_MEMBERS = 2;

  // 各單元頁面：unit = 紀錄所屬單元；requires = 需要哪一道任務密碼；start = 進入即記錄「開始學習」。
  const PAGES = Object.freeze({
    "opening.html": { unit: "hue", requires: "hue", start: true },
    "hue-intro.html": { unit: "hue", requires: "hue" },
    "index01.html": { unit: "hue", requires: "hue" },
    "hue-password.html": { unit: "hue", requires: "hue" },
    "brightness-intro.html": { unit: "brightness", requires: "brightness", start: true },
    "index02.html": { unit: "brightness", requires: "brightness" },
    "brightness-password.html": { unit: "brightness", requires: "brightness" },
    "chroma-intro.html": { unit: "chroma", requires: "chroma", start: true },
    "index03.html": { unit: "chroma", requires: "chroma" },
    "chroma-password.html": { unit: "chroma", requires: "chroma" },
    "elements-intro.html": { unit: "elements", requires: "chroma", start: true },
    "elements-password.html": { unit: "elements", requires: "chroma" }
  });

  // ---- 本機模擬資料（下一階段改由 Firebase 的 classConfigs 提供）----
  const seatRange = (last) => Array.from({ length: last }, (_, index) => index + 1);
  const MOCK_CONFIG = Object.freeze({
    academicYear: "115",
    classes: ["701", "702", "703", "704", "705", "706", "707", "708", "709", "710", "711", "712", "713", "714", "715"]
      .map((id) => Object.freeze({ id, validSeatNumbers: Object.freeze(seatRange(30)) })),
    // 老師設定的任務開啟密碼（4 位數字）。byClass 可針對個別班級另設。
    taskPasswords: Object.freeze({
      default: Object.freeze({ hue: "1111", brightness: "2222", chroma: "3333" }),
      byClass: Object.freeze({})
    })
  });

  const mockBackend = {
    mode: "local-mock",
    getConfig() {
      return MOCK_CONFIG;
    },
    async verifyTaskPassword(stage, classId, password) {
      const classPasswords = MOCK_CONFIG.taskPasswords.byClass[classId] || MOCK_CONFIG.taskPasswords.default;
      const expected = classPasswords[stage];
      if (!expected) return { success: false, valid: false, message: "找不到這道任務的設定，請告訴老師。" };
      if (String(password).trim() !== expected) {
        return { success: true, valid: false, message: "任務密碼不正確，請再確認老師公布的密碼。" };
      }
      return { success: true, valid: true };
    },
    async writeCheckpoint(entry) {
      const records = readJson(STORAGE.records, []);
      const list = Array.isArray(records) ? records : [];
      const existing = list.find((item) => item.groupKey === entry.groupKey
        && item.unit === entry.unit && item.checkpoint === entry.checkpoint);
      if (existing) {
        existing.lastAt = entry.at;
        existing.count = (existing.count || 1) + 1;
      } else {
        list.push({
          academicYear: entry.academicYear,
          classId: entry.classId,
          seats: entry.seats,
          groupKey: entry.groupKey,
          memberKeys: entry.memberKeys,
          unit: entry.unit,
          checkpoint: entry.checkpoint,
          firstAt: entry.at,
          lastAt: entry.at,
          count: 1
        });
      }
      writeJson(STORAGE.records, list);
      return { ok: true };
    }
  };

  // ---- 小工具 ----
  function readJson(key, fallback, storage = window.localStorage) {
    try {
      const value = JSON.parse(storage.getItem(key) ?? "null");
      return value ?? fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value, storage = window.localStorage) {
    try {
      storage.setItem(key, JSON.stringify(value));
    } catch (error) {
      /* 儲存空間無法使用時，本次仍可繼續操作 */
    }
  }

  function removeKey(key, storage = window.localStorage) {
    try {
      storage.removeItem(key);
    } catch (error) {
      /* ignore */
    }
  }

  const formatSeat = (seat) => String(Number(seat)).padStart(2, "0");

  // 與視覺實驗室相同的學生代碼：學年度-班級-座號。
  function buildStudentKey(academicYear, classId, seatNo) {
    const year = String(academicYear);
    const id = String(classId);
    const seat = Number(seatNo);
    if (!/^\d+$/.test(year) || !/^\d{3}$/.test(id) || !Number.isInteger(seat) || seat <= 0) return null;
    return `${year}-${id}-${seat}`;
  }

  function classConfig(classId) {
    return MOCK_CONFIG.classes.find((item) => item.id === String(classId)) || null;
  }

  // 建立一組：同一班、1～3 位不重複的有效座號。不合格時回傳 null。
  function createGroup(classId, seats) {
    const config = backend.getConfig();
    const room = config.classes.find((item) => item.id === String(classId));
    if (!room || !Array.isArray(seats)) return null;
    const numbers = seats.map(Number);
    if (numbers.length < MIN_MEMBERS || numbers.length > MAX_MEMBERS) return null;
    if (new Set(numbers).size !== numbers.length) return null;
    if (numbers.some((seat) => !room.validSeatNumbers.includes(seat))) return null;
    const sorted = [...numbers].sort((a, b) => a - b);
    const memberKeys = sorted.map((seat) => buildStudentKey(config.academicYear, room.id, seat));
    if (memberKeys.some((key) => !key)) return null;
    return {
      academicYear: config.academicYear,
      classId: room.id,
      seats: sorted,
      memberKeys,
      groupKey: `${config.academicYear}-${room.id}-${sorted.map(formatSeat).join("-")}`
    };
  }

  function isSameGroup(saved) {
    if (!saved || !Array.isArray(saved.seats)) return null;
    const rebuilt = createGroup(saved.classId, saved.seats);
    return rebuilt && rebuilt.groupKey === saved.groupKey && rebuilt.academicYear === saved.academicYear ? rebuilt : null;
  }

  function currentGroup() {
    return isSameGroup(readJson(STORAGE.group, null));
  }

  function describeGroup(group = currentGroup()) {
    if (!group) return "";
    return `${group.classId} 班 ${group.seats.map(formatSeat).join("、")} 號`;
  }

  // 新的一組開始使用：清掉上一組的任務密碼狀態，避免紀錄混用。
  function signIn(group) {
    const checked = group && isSameGroup(group);
    if (!checked) return null;
    writeJson(STORAGE.group, { ...checked, signedInAt: new Date().toISOString() });
    removeKey(STORAGE.unlocks);
    removeKey(STORAGE.teacherPreview, window.sessionStorage);
    return checked;
  }

  // 結束本次使用／更換組員。
  function signOut() {
    removeKey(STORAGE.group);
    removeKey(STORAGE.unlocks);
    return null;
  }

  // 任務密碼通過的狀態只屬於目前這一組。
  function readUnlocks() {
    const group = currentGroup();
    const saved = readJson(STORAGE.unlocks, null);
    if (!group || !saved || saved.groupKey !== group.groupKey || typeof saved.stages !== "object") return {};
    return saved.stages;
  }

  function isUnlocked(stage) {
    return readUnlocks()[stage] === true;
  }

  function unlock(stage) {
    const group = currentGroup();
    if (!group || !TASK_STAGES.includes(stage)) return false;
    writeJson(STORAGE.unlocks, { groupKey: group.groupKey, stages: { ...readUnlocks(), [stage]: true } });
    return true;
  }

  async function verifyTaskPassword(stage, classId, password) {
    return backend.verifyTaskPassword(stage, classId, password);
  }

  function isTeacherPreview() {
    return readJson(STORAGE.teacherPreview, false, window.sessionStorage) === true;
  }

  // 紀錄點：同一頁面只送一次；教師預覽與未登記身分時不記錄。
  const sentThisPage = new Set();
  function record(unit, checkpoint) {
    if (!UNITS[unit] || !CHECKPOINTS[checkpoint]) return Promise.resolve({ ok: false, reason: "invalid" });
    if (isTeacherPreview()) return Promise.resolve({ ok: false, reason: "teacher-preview" });
    const group = currentGroup();
    if (!group) return Promise.resolve({ ok: false, reason: "no-group" });
    const marker = `${group.groupKey}|${unit}|${checkpoint}`;
    if (sentThisPage.has(marker)) return Promise.resolve({ ok: true, reason: "already-sent" });
    sentThisPage.add(marker);
    return backend.writeCheckpoint({ ...group, unit, checkpoint, at: new Date().toISOString() })
      .catch(() => ({ ok: false, reason: "write-failed" }));
  }

  function records() {
    const list = readJson(STORAGE.records, []);
    return Array.isArray(list) ? list : [];
  }

  function clearRecords() {
    removeKey(STORAGE.records);
  }

  const backend = mockBackend;

  // ---- 頁面進入檢查 ----
  const pageName = decodeURIComponent(window.location.pathname.split("/").pop() || "index.html");

  if (pageName === "teacher-checkpoints.html") {
    // 教師截點頁打開的單元頁面屬於教師預覽：不檢查任務密碼、不寫入學生紀錄。
    writeJson(STORAGE.teacherPreview, true, window.sessionStorage);
  }

  const page = PAGES[pageName];
  if (page && !isTeacherPreview()) {
    if (!currentGroup() || !isUnlocked(page.requires)) {
      window.location.replace("index.html");
    } else if (page.start) {
      record(page.unit, "start");
    }
  }

  window.ColorLearning = Object.freeze({
    UNITS,
    CHECKPOINTS,
    TASK_STAGES,
    MIN_MEMBERS,
    MAX_MEMBERS,
    DEFAULT_MEMBERS,
    backendMode: backend.mode,
    getConfig: () => backend.getConfig(),
    classConfig,
    formatSeat,
    buildStudentKey,
    createGroup,
    currentGroup,
    describeGroup,
    signIn,
    signOut,
    isUnlocked,
    unlock,
    verifyTaskPassword,
    isTeacherPreview,
    record,
    records,
    clearRecords
  });
})();
