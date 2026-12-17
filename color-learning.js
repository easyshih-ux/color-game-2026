// 色彩學 2.0：跨網頁共用的學生身分及學習紀錄模組
//
// 每個頁面只要在 <head> 載入本檔即可。這份模組負責：
//   1. 組員身分：班級＋組員座號（預設兩人，可 1～3 人，同班），存在這台 iPad 的瀏覽器中。
//   2. 任務密碼：三道封印各自需要老師設定的開啟密碼；通過後只對「目前這一組」有效。
//   3. 進入檢查：未登記組員或未輸入該任務密碼，直接打開單元網址會被帶回首頁。
//   4. 學習紀錄：開始學習（start）、教材學習完成（materialDone）、遊戲闖關完成（gameDone）。
//   5. 小組進度續接：各任務完成到第幾個小關卡（groupProgress），同一組員組合下次登記可從未完成的小關卡接續。
//
// 身分規則沿用「形式原理視覺實驗室」：學年度＋三位數班級＋座號，studentKey = 學年度-班級-座號。
//
// 後端：正式網站一律使用 Firebase 正式專案（下方 FIREBASE_SETTINGS）。
// /* @local-only:start */
// 本機開發（127.0.0.1／localhost）預設使用本機模擬資料，不會連到正式專案；網址加上 ?backend= 可切換：
//   mock     本機模擬資料（Phase 3B）。
//   emulator 本機 Firebase 模擬器（Phase 4B），不連線雲端。
//   firebase 正式 Firebase 專案（只在正式雲端驗收時使用）。
// 標記 @local-only 之間的程式只供本機開發與測試；正式部署建置（scripts/build-site.mjs）會整段移除並掃描檢查。
// /* @local-only:end */
(() => {
  "use strict";

  const STORAGE = Object.freeze({
    group: "colorGame2.currentGroup.v1",
    unlocks: "colorGame2.taskUnlocks.v1",
    /* @local-only:start */ records: "colorGame2.mockRecords.v1", /* @local-only:end */
    teacherPreview: "colorGame2.teacherPreview.v1",
    /* @local-only:start */ mockProgress: "colorGame2.mockGroupProgress.v1", /* @local-only:end */
    /* @local-only:start */ mockWorks: "colorGame2.mockChromaWorks.v1", /* @local-only:end */
    /* @local-only:start */ backendOverride: "colorGame2.backendMode" /* @local-only:end */
  });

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
  const CHECKPOINT_SUFFIX = Object.freeze({ start: "Started", materialDone: "MaterialDone", gameDone: "GameDone" });
  const TASK_STAGES = Object.freeze(["hue", "brightness", "chroma"]);
  const MIN_MEMBERS = 1;
  const MAX_MEMBERS = 3;
  const DEFAULT_MEMBERS = 2;
  const ATTEMPT_GAP_MS = 3300;   // 規則要求兩次嘗試至少間隔 3 秒
  const MAX_ATTEMPTS = 30;       // 規則：同一次使用最多 30 次
  const ACTIVE_REMIND_MS = 50 * 60 * 1000; // 組員在其他平板登記後 50 分鐘（約一節課）內且未結束使用，登記時提醒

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
  const TEACHER_URL_PARAMS = ["teacherStep", "teacherLevel"];

  // 小組進度續接：每個任務只記「已完成到第幾個小關卡」（小關卡須依序完成），不記逐題作答與作品內容。
  //   hue／brightness／chroma：教材遊戲頁（index01／02／03）完成的小關卡數；
  //   …Password：驗收頁第 1 段是否通過（1＝下次直接從第 2 段開始）。
  // 同一組員組合（座號由小到大，不分登記順序、日期與 iPad）共用一份進度；不同組合各自獨立，不互相繼承。
  // 與個人學習紀錄（studentProgress）分開；教師後台的四種學習狀態不受影響。
  const PROGRESS_FIELDS = Object.freeze({ hue: 6, brightness: 4, chroma: 4, huePassword: 1, brightnessPassword: 1, chromaPassword: 1 });
  const PROGRESS_UNITS = Object.freeze({
    hue: { game: "index01.html", password: "hue-password.html" },
    brightness: { game: "index02.html", password: "brightness-password.html" },
    chroma: { game: "index03.html", password: "chroma-password.html" }
  });
  const progressId = (group) => group.memberKeys.join("_");

  // ---- 彩度第 4 關作品（chromaWorks）：每組每一輪（彩度重設次數）一件，繳交後不能覆蓋 ----
  // 色彩以整數 HSL 儲存（與學生調色滑桿完全相同，可原樣還原）；cells 為 32 格依「列 × 8 + 欄」順序，
  // 每格 9 位數字「色相 3 位、彩度 3 位、明度 3 位」，例如 hsl(210 80% 55%) → 210080055。
  const CHROMA_WORK = Object.freeze({ cols: 8, rows: 4, cells: 32, layout: "row-major", formatVersion: 1, titleMax: 40,
    hue: [0, 360], sat: [0, 100], light: [20, 90] });
  const chromaWorkId = (group, epoch) => `${progressId(group)}_r${Number(epoch) || 0}`;
  const inRange = (value, [min, max]) => Number.isInteger(value) && value >= min && value <= max;
  function encodeChromaCells(cells) {
    if (!Array.isArray(cells) || cells.length !== CHROMA_WORK.cells) return null;
    const pad = (value) => String(value).padStart(3, "0");
    const parts = [];
    for (const cell of cells) {
      const [h, s, l] = Array.isArray(cell) ? cell.map(Number) : [];
      if (!inRange(h, CHROMA_WORK.hue) || !inRange(s, CHROMA_WORK.sat) || !inRange(l, CHROMA_WORK.light)) return null;
      parts.push(pad(h) + pad(s) + pad(l));
    }
    return parts.join("");
  }
  function decodeChromaCells(text) {
    if (typeof text !== "string" || !/^[0-9]{288}$/.test(text)) return null;
    return Array.from({ length: CHROMA_WORK.cells }, (_, index) => {
      const part = text.slice(index * 9, index * 9 + 9);
      return [Number(part.slice(0, 3)), Number(part.slice(3, 6)), Number(part.slice(6, 9))];
    });
  }
  const chromaCellColor = ([h, s, l]) => `hsl(${h} ${s}% ${l}%)`;
  function cleanWork(id, data) {
    const cells = data ? decodeChromaCells(data.cells) : null;
    if (!cells) return null;
    const at = data.submittedAt?.toDate ? data.submittedAt.toDate().toISOString() : (typeof data.submittedAt === "string" ? data.submittedAt : "");
    return { id, title: String(data.title || ""), cells, seats: data.seats || [], classId: data.classId, academicYear: data.academicYear,
      chromaReset: Number(data.chromaReset) || 0, submittedAt: at };
  }
  // 進度欄位所屬的任務（驗收第 1 段與該任務一起重設）。
  const PROGRESS_UNIT_OF = Object.freeze({ hue: "hue", brightness: "brightness", chroma: "chroma", huePassword: "hue", brightnessPassword: "brightness", chromaPassword: "chroma" });
  // 重設次數：教師在後台重設某任務時加 1。學生寫入時一併帶上登記時讀到的次數；
  // 次數不同（例如舊平板的快取或離線待送資料）會被規則拒絕，已重設的進度不會被舊資料恢復。
  // 三屬性綜合挑戰只有 1 題認證碼，沒有小關卡續接，不在小組進度內；重設彩度不影響綜合挑戰（個人紀錄亦不變）。
  function cleanEpochs(data) {
    const out = {};
    Object.keys(PROGRESS_UNITS).forEach((unit) => {
      const value = Number(data?.[unit + "Reset"]);
      out[unit] = Number.isInteger(value) && value > 0 ? value : 0;
    });
    return out;
  }

  // 只留下合法的欄位與數值（雲端或本機資料異常時從頭開始）。
  function cleanProgress(data) {
    const out = {};
    Object.entries(PROGRESS_FIELDS).forEach(([field, max]) => {
      const value = Number(data?.[field]);
      if (Number.isInteger(value) && value > 0) out[field] = Math.min(value, max);
    });
    return out;
  }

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

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const formatSeat = (seat) => String(Number(seat)).padStart(2, "0");

  function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = window.setTimeout(() => reject(Object.assign(new Error(message), { code: "color/timeout" })), ms);
    });
    return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer));
  }

  function randomId(length = 20) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = new Uint8Array(length);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  }

  // 與視覺實驗室相同的學生代碼：學年度-班級-座號。
  function buildStudentKey(academicYear, classId, seatNo) {
    const year = String(academicYear);
    const id = String(classId);
    const seat = Number(seatNo);
    if (!/^\d+$/.test(year) || !/^\d{3}$/.test(id) || !Number.isInteger(seat) || seat <= 0) return null;
    return `${year}-${id}-${seat}`;
  }

  // ---- 後端選擇 ----
  // 正式 Firebase 專案「色彩封印之門 2.0」（ysjh-color-game）的網頁應用程式設定：公開識別碼，不是密碼。
  const FIREBASE_SETTINGS = Object.freeze({
    mode: "firebase",
    config: Object.freeze({
      apiKey: "AIzaSyD2SB8I4srQwdY4b4w5svoqrD2k60pBDiI",
      authDomain: "ysjh-color-game.firebaseapp.com",
      projectId: "ysjh-color-game",
      storageBucket: "ysjh-color-game.firebasestorage.app",
      messagingSenderId: "630338162206",
      appId: "1:630338162206:web:657188c2214c102ad9680f"
    })
  });
  const settings = FIREBASE_SETTINGS;
  let mode = settings.mode;
  /* @local-only:start */
  // 本機開發：預設使用本機模擬資料，不會連到正式專案；網址加上 ?backend=mock｜emulator｜firebase 可切換（只在本機有效）。
  const isLocalHost = ["127.0.0.1", "localhost"].includes(window.location.hostname);
  const LOCAL_MODES = ["mock", "emulator", "firebase"];
  if (isLocalHost) {
    mode = "mock";
    const requested = new URLSearchParams(window.location.search).get("backend");
    if (LOCAL_MODES.includes(requested)) writeJson(STORAGE.backendOverride, requested);
    const override = readJson(STORAGE.backendOverride, null);
    if (LOCAL_MODES.includes(override)) mode = override;
  }

  // ---- 本機模擬資料（只供本機驗收；正式版不使用）----
  const seatRange = (last) => Array.from({ length: last }, (_, index) => index + 1);
  const MOCK_CONFIG = Object.freeze({
    academicYear: "115",
    classes: ["701", "702", "703", "704", "705", "706", "707", "708", "709", "710", "711", "712", "713", "714", "715"]
      .map((id) => Object.freeze({ id, validSeatNumbers: Object.freeze(seatRange(30)) })),
    taskPasswords: Object.freeze({ hue: "1111", brightness: "2222", chroma: "3333" })
  });

  const mockBackend = {
    mode: "mock",
    async loadConfig() {
      return { academicYear: MOCK_CONFIG.academicYear, classes: MOCK_CONFIG.classes };
    },
    async startSession(group) {
      const saved = readJson(STORAGE.mockProgress, {})[progressId(group)];
      return { sessionId: randomId(), recorded: {}, progress: cleanProgress(saved), epochs: cleanEpochs(saved) };
    },
    async readProgress(group) {
      const saved = readJson(STORAGE.mockProgress, {})[progressId(group)];
      return { progress: cleanProgress(saved), epochs: cleanEpochs(saved) };
    },
    async endSession() {},
    async activeElsewhere() { return []; },
    async writeProgress(group, field, value, epoch) {
      const all = readJson(STORAGE.mockProgress, {});
      const id = progressId(group);
      const unit = PROGRESS_UNIT_OF[field];
      if (cleanEpochs(all[id])[unit] !== epoch) return { ok: false, reason: "reset" };
      all[id] = { ...(all[id] || {}), [field]: Math.max(value, Number(all[id]?.[field]) || 0) };
      writeJson(STORAGE.mockProgress, all);
      return { ok: true };
    },
    async submitChromaWork(group, work) {
      const all = readJson(STORAGE.mockWorks, {});
      if (cleanEpochs(readJson(STORAGE.mockProgress, {})[progressId(group)]).chroma !== work.chromaReset) return { ok: false, reason: "reset" };
      if (all[work.id]) return { ok: true, existing: true, data: all[work.id] };
      all[work.id] = { ...work.fields, submittedAt: new Date().toISOString() };
      writeJson(STORAGE.mockWorks, all);
      return { ok: true, existing: false, data: all[work.id] };
    },
    async readChromaWork(group, id) {
      return readJson(STORAGE.mockWorks, {})[id] || null;
    },
    async verifyTaskPassword(stage, group, password) {
      if (String(password).trim() !== MOCK_CONFIG.taskPasswords[stage]) {
        return { success: true, valid: false, message: "任務密碼不正確，請再確認老師公布的密碼。" };
      }
      return { success: true, valid: true };
    },
    async writeCheckpoint(group, unit, checkpoint) {
      const at = new Date().toISOString();
      const list = readJson(STORAGE.records, []);
      const records = Array.isArray(list) ? list : [];
      const existing = records.find((item) => item.groupKey === group.groupKey && item.unit === unit && item.checkpoint === checkpoint);
      if (existing) {
        existing.lastAt = at;
        existing.count = (existing.count || 1) + 1;
      } else {
        records.push({ academicYear: group.academicYear, classId: group.classId, seats: group.seats, groupKey: group.groupKey,
          memberKeys: group.memberKeys, unit, checkpoint, firstAt: at, lastAt: at, count: 1 });
      }
      writeJson(STORAGE.records, records);
      return { ok: true };
    }
  };
  /* @local-only:end */

  // ---- Firebase（模擬器或正式專案）----
  const FIREBASE_SDK_VERSION = "12.18.0";
  /* @local-only:start */
  const EMULATOR_CONFIG = Object.freeze({
    apiKey: "demo-color-game-key",
    authDomain: "demo-color-game.firebaseapp.com",
    projectId: "demo-color-game",
    appId: "demo-color-game"
  });
  /* @local-only:end */
  let clientPromise = null;

  function firebaseClient() {
    if (!clientPromise) {
      const sdk = (name) => import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-${name}.js`);
      clientPromise = Promise.all([sdk("app"), sdk("auth"), sdk("firestore")]).then(async ([appSdk, authSdk, fs]) => {
        let config = settings.config;
        /* @local-only:start */ if (mode === "emulator") config = EMULATOR_CONFIG; /* @local-only:end */
        if (!config) throw Object.assign(new Error("Firebase 尚未設定"), { code: "color/not-configured" });
        const app = appSdk.initializeApp(config);
        const auth = authSdk.getAuth(app);
        let db;
        try {
          // 尚未送出的紀錄會先存在這台平板；換頁後由下一頁自動補送。
          db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache() });
        } catch (error) {
          db = fs.getFirestore(app);
        }
        // 離開頁面時關閉連線並釋放本機暫存，下一頁才能立即接手送出紀錄。
        window.addEventListener("pagehide", () => { fs.terminate(db).catch(() => {}); }, { once: true });
        /* @local-only:start */
        if (mode === "emulator") {
          authSdk.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
          fs.connectFirestoreEmulator(db, "127.0.0.1", 8080);
        }
        /* @local-only:end */
        await auth.authStateReady();
        if (!auth.currentUser) await authSdk.signInAnonymously(auth);
        return { auth, db, fs };
      }).catch((error) => {
        clientPromise = null;
        throw error;
      });
    }
    return clientPromise;
  }

  const firebaseBackend = {
    mode,
    async loadConfig() {
      const { db, fs } = await firebaseClient();
      const yearDoc = await fs.getDoc(fs.doc(db, "appSettings", "academicYear"));
      const academicYear = yearDoc.exists() ? String(yearDoc.data().activeAcademicYear) : "";
      if (!academicYear) return { academicYear: "", classes: [] };
      const snapshot = await fs.getDocs(fs.query(fs.collection(db, "classConfigs"), fs.where("academicYear", "==", academicYear)));
      const classes = snapshot.docs.map((item) => item.data())
        .filter((item) => item.active === true)
        .map((item) => ({ id: String(item.classId), validSeatNumbers: (item.validSeatNumbers || []).map(Number).sort((a, b) => a - b) }))
        .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
      return { academicYear, classes };
    },
    async startSession(group) {
      const { auth, db, fs } = await firebaseClient();
      const uid = auth.currentUser.uid;
      const sessionId = randomId();
      const deviceRef = fs.doc(db, "deviceSessions", uid);
      const existing = await fs.getDocFromServer(deviceRef);
      const batch = fs.writeBatch(db);
      batch.set(fs.doc(db, "groupSessions", sessionId), {
        sessionId, uid, academicYear: group.academicYear, classId: group.classId,
        seats: group.seats, memberKeys: group.memberKeys, createdAt: fs.serverTimestamp()
      });
      batch.set(deviceRef, {
        uid, currentSessionId: sessionId, academicYear: group.academicYear, classId: group.classId,
        memberKeys: group.memberKeys, attemptCount: 0, pendingStage: "", pendingCode: "", updatedAt: fs.serverTimestamp(),
        // 換組時沿用上一次嘗試的時間：規則不允許用換組重設等待時間。
        lastAttemptAt: existing.exists() ? existing.data().lastAttemptAt : fs.serverTimestamp()
      });
      // 使用中組員：只供其他平板登記時提醒，不擋登記與紀錄。
      group.memberKeys.forEach((key) => batch.set(fs.doc(db, "activeMembers", key), {
        studentKey: key, sessionId, uid, startedAt: fs.serverTimestamp(), ended: false
      }));
      await withTimeout(batch.commit(), 15000, "連線逾時");
      const recorded = {};
      await Promise.all(group.memberKeys.map(async (key) => {
        const snapshot = await fs.getDocFromServer(fs.doc(db, "studentProgress", key));
        recorded[key] = snapshot.exists() ? Object.keys(snapshot.data()).filter((name) => name.endsWith("At") && name !== "lastActiveAt").map((name) => name.slice(0, -2)) : [];
      }));
      const lastAttemptAt = existing.exists() && existing.data().lastAttemptAt ? existing.data().lastAttemptAt.toMillis() : Date.now();
      // 同一組員組合的小組進度（換 iPad、隔週上課也從雲端讀回）；讀不到時從頭開始，不影響登記。
      let progress = {};
      let epochs = cleanEpochs(null);
      try {
        ({ progress, epochs } = await firebaseBackend.readProgress(group));
      } catch (error) {
        /* 讀不到小組進度時從第一關開始 */
      }
      return { sessionId, recorded, lastAttemptAt, progress, epochs };
    },
    async readProgress(group) {
      const { db, fs } = await firebaseClient();
      const snapshot = await withTimeout(fs.getDocFromServer(fs.doc(db, "groupProgress", progressId(group))), 8000, "連線逾時");
      const data = snapshot.exists() ? snapshot.data() : null;
      return { progress: cleanProgress(data), epochs: cleanEpochs(data) };
    },
    // 每完成一個小關卡就寫入（只增不減）。離線時先存在這台平板，恢復連線後依序補送；
    // 規則會檢查這台平板目前登記的組員與本組相同，且已通過該任務密碼，因此不會寫到下一組。
    async writeProgress(group, field, value, epoch) {
      const { db, fs } = await firebaseClient();
      await fs.setDoc(fs.doc(db, "groupProgress", progressId(group)), {
        academicYear: group.academicYear, classId: group.classId, seats: group.seats, memberKeys: group.memberKeys,
        [field]: value, [PROGRESS_UNIT_OF[field] + "Reset"]: epoch, updatedAt: fs.serverTimestamp()
      }, { merge: true });
      return { ok: true };
    },
    // 作品繳交：以交易（transaction）寫入，必須連上伺服器並得到確認才算成功；離線時不會先存在平板、也不會誤顯示成功。
    // 同一組同一輪只有一件（文件編號固定）：已存在時不覆蓋，直接回傳已繳交的作品（重複點擊、換 iPad 重送都不會產生第二件）。
    async submitChromaWork(group, work) {
      const { db, fs } = await firebaseClient();
      const ref = fs.doc(db, "chromaWorks", work.id);
      return withTimeout(fs.runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (snapshot.exists()) return { ok: true, existing: true, data: snapshot.data() };
        transaction.set(ref, { ...work.fields, submittedAt: fs.serverTimestamp() });
        return { ok: true, existing: false };
      }), 20000, "連線逾時").then(async (result) => {
        if (result.existing) return result;
        // 讀回伺服器上的資料（含伺服器時間），確認已儲存。
        const saved = await withTimeout(fs.getDocFromServer(ref), 8000, "連線逾時").catch(() => null);
        return { ok: true, existing: false, data: saved?.exists() ? saved.data() : { ...work.fields, submittedAt: new Date().toISOString() } };
      });
    },
    async readChromaWork(group, id) {
      const { db, fs } = await firebaseClient();
      const snapshot = await withTimeout(fs.getDocFromServer(fs.doc(db, "chromaWorks", id)), 8000, "連線逾時");
      return snapshot.exists() ? snapshot.data() : null;
    },
    async endSession(group) {
      if (!group?.sessionId) return;
      const { auth, db, fs } = await firebaseClient();
      const batch = fs.writeBatch(db);
      batch.update(fs.doc(db, "deviceSessions", auth.currentUser.uid), {
        currentSessionId: "", memberKeys: [], pendingStage: "", pendingCode: "", updatedAt: fs.serverTimestamp()
      });
      batch.update(fs.doc(db, "groupSessions", group.sessionId), { endedAt: fs.serverTimestamp() });
      // 先等這一組尚未送出的紀錄完成，最多 3 秒就交給下一組；未完成的部分會在背景繼續送出（已存在這台平板）。
      await withTimeout(fs.waitForPendingWrites(db), 3000, "紀錄尚未全部送出").catch(() => {});
      // 結束紀錄排在這一組其他紀錄之後送出；不等待回應，未送出的部分保存在這台平板，恢復連線後依序補送。
      batch.commit().catch(() => {});
      // 標記組員已結束使用（若已改在其他平板登記，資料庫會拒絕，不影響其他資料）。
      group.memberKeys.forEach((key) => fs.updateDoc(fs.doc(db, "activeMembers", key), { ended: true }).catch(() => {}));
    },
    // 登記前檢查：哪些組員已在其他平板登記、尚未結束使用，且在提醒時間內。讀不到時不提醒。
    async activeElsewhere(group) {
      const { auth, db, fs } = await firebaseClient();
      const uid = auth.currentUser?.uid;
      const found = await Promise.all(group.memberKeys.map(async (key, index) => {
        try {
          const snapshot = await withTimeout(fs.getDocFromServer(fs.doc(db, "activeMembers", key)), 5000, "連線逾時");
          const data = snapshot.exists() ? snapshot.data() : null;
          const minutes = data && data.startedAt ? Math.floor((Date.now() - data.startedAt.toMillis()) / 60000) : null;
          // 同一台平板（同一個匿名身分）剛結束使用又重新登記：結束標記可能尚未送達，不算「在其他平板使用中」。
          return data && data.ended === false && data.uid !== uid && minutes !== null && minutes * 60000 < ACTIVE_REMIND_MS
            ? { seat: group.seats[index], minutes: Math.max(0, minutes) } : null;
        } catch (error) {
          return null;
        }
      }));
      return found.filter(Boolean);
    },
    async verifyTaskPassword(stage, group, password) {
      const { auth, db, fs } = await firebaseClient();
      const uid = auth.currentUser.uid;
      const unlockRef = fs.doc(db, "taskUnlocks", `${group.sessionId}_${stage}`);
      try {
        if ((await fs.getDocFromServer(unlockRef)).exists()) return { success: true, valid: true };
      } catch (error) {
        /* 尚未解鎖時讀不到，屬正常情況 */
      }
      const deviceRef = fs.doc(db, "deviceSessions", uid);
      const device = (await fs.getDocFromServer(deviceRef)).data();
      if (!device || device.currentSessionId !== group.sessionId) {
        return { success: false, valid: false, message: "這台平板的組別資料已變更，請重新登記組員。" };
      }
      if (device.attemptCount >= MAX_ATTEMPTS) {
        return { success: true, valid: false, message: "嘗試次數過多，請告訴老師，或結束使用後重新登記組員。" };
      }
      const waitMs = (device.lastAttemptAt ? device.lastAttemptAt.toMillis() : 0) + ATTEMPT_GAP_MS - Date.now();
      if (waitMs > 0) await sleep(Math.min(waitMs, ATTEMPT_GAP_MS));
      try {
        await withTimeout(fs.updateDoc(deviceRef, {
          attemptCount: device.attemptCount + 1, lastAttemptAt: fs.serverTimestamp(),
          pendingStage: stage, pendingCode: String(password), updatedAt: fs.serverTimestamp()
        }), 15000, "連線逾時");
      } catch (error) {
        if (error?.code === "permission-denied") return { success: true, valid: false, message: "請稍候幾秒，再試一次。" };
        throw error;
      }
      try {
        await withTimeout(fs.setDoc(unlockRef, {
          sessionId: group.sessionId, stage, uid, academicYear: group.academicYear, classId: group.classId, createdAt: fs.serverTimestamp()
        }), 15000, "連線逾時");
        return { success: true, valid: true };
      } catch (error) {
        if (error?.code === "permission-denied") {
          return { success: true, valid: false, message: "任務密碼不正確，或這道任務尚未開放。" };
        }
        throw error;
      }
    },
    async writeCheckpoint(group, unit, checkpoint) {
      const { db, fs } = await firebaseClient();
      const name = unit + CHECKPOINT_SUFFIX[checkpoint];
      const recorded = group.recorded || {};
      const newMembers = group.memberKeys.filter((key) => !(recorded[key] || []).includes(name));
      const batch = fs.writeBatch(db);
      batch.update(fs.doc(db, "groupSessions", group.sessionId), { lastCheckpoint: name, [`${name}At`]: fs.serverTimestamp() });
      newMembers.forEach((key) => {
        const seatNo = Number(key.split("-")[2]);
        batch.set(fs.doc(db, "studentProgress", key), {
          academicYear: group.academicYear, classId: group.classId, seatNo, studentKey: key,
          lastActiveAt: fs.serverTimestamp(), lastCheckpoint: name,
          [`${name}At`]: fs.serverTimestamp(), [`${name}With`]: group.seats, [`${name}Session`]: group.sessionId
        }, { merge: true });
      });
      // 送出成功後才記在本機；若換頁時尚未送出，下一頁會自動補送；重複觸發時規則只接受第一次。
      const markSent = (result) => {
        // 只標記送出這筆紀錄的那一組；若送達時已換下一組，不得影響下一組的紀錄狀態。
        updateGroupCache(group.sessionId, (saved) => {
          group.memberKeys.forEach((key) => { if (!(saved.recorded[key] || []).includes(name)) saved.recorded[key] = [...(saved.recorded[key] || []), name]; });
          saved.sent = [...new Set([...(saved.sent || []), name])];
        });
        return result;
      };
      return batch.commit().then(() => markSent({ ok: true })).catch(async (error) => {
        if (error?.code !== "permission-denied") throw error;
        return markSent(await retryCheckpoint(group, name));
      });
    }
  };

  // 本機快取與雲端不一致時（例如組員已在別台平板完成同一階段），重新讀取後只補寫缺少的部分。
  async function retryCheckpoint(group, name) {
    const { db, fs } = await firebaseClient();
    const sessionRef = fs.doc(db, "groupSessions", group.sessionId);
    const session = (await fs.getDocFromServer(sessionRef)).data() || {};
    const batch = fs.writeBatch(db);
    let writes = 0;
    if (!session[`${name}At`]) {
      batch.update(sessionRef, { lastCheckpoint: name, [`${name}At`]: fs.serverTimestamp() });
      writes += 1;
    }
    for (const key of group.memberKeys) {
      const progress = (await fs.getDocFromServer(fs.doc(db, "studentProgress", key))).data() || {};
      if (progress[`${name}At`]) continue;
      batch.set(fs.doc(db, "studentProgress", key), {
        academicYear: group.academicYear, classId: group.classId, seatNo: Number(key.split("-")[2]), studentKey: key,
        lastActiveAt: fs.serverTimestamp(), lastCheckpoint: name,
        [`${name}At`]: fs.serverTimestamp(), [`${name}With`]: group.seats, [`${name}Session`]: group.sessionId
      }, { merge: true });
      writes += 1;
    }
    if (writes) await batch.commit();
    return { ok: true, retried: true };
  }

  const unavailableBackend = {
    mode: "unavailable",
    async loadConfig() { throw Object.assign(new Error("Firebase 尚未設定"), { code: "color/not-configured" }); },
    async startSession() { throw Object.assign(new Error("Firebase 尚未設定"), { code: "color/not-configured" }); },
    async endSession() {},
    async activeElsewhere() { return []; },
    async verifyTaskPassword() { return { success: false, valid: false, message: "網站尚未完成雲端設定，請告訴老師。" }; },
    async writeCheckpoint() { return { ok: false }; },
    async writeProgress() { return { ok: false }; },
    async readProgress() { return { progress: {}, epochs: cleanEpochs(null) }; },
    async submitChromaWork() { return { ok: false, reason: "unavailable" }; },
    async readChromaWork() { return null; }
  };

  /* @local-only:start */
  // 本機模擬資料（含模擬任務密碼）與本機模擬器只能在本機使用；即使原始檔誤部署，也不會在正式網址啟用。
  if (!isLocalHost && mode !== "firebase") mode = "unavailable";
  /* @local-only:end */
  const backend =
    /* @local-only:start */ mode === "mock" ? mockBackend : mode === "emulator" ? firebaseBackend : /* @local-only:end */
    (mode === "firebase" && settings.config) ? firebaseBackend : unavailableBackend;

  // ---- 班級設定 ----
  let loadedConfig = null;
  let configPromise = null;
  function loadConfig() {
    if (!configPromise) {
      configPromise = backend.loadConfig().then((config) => {
        loadedConfig = config;
        return config;
      }).catch((error) => {
        configPromise = null;
        throw error;
      });
    }
    return configPromise;
  }

  function classConfig(classId) {
    return loadedConfig?.classes.find((item) => item.id === String(classId)) || null;
  }

  // 建立一組：同一班、1～3 位不重複的有效座號。不合格時回傳 null。
  function createGroup(classId, seats) {
    const room = classConfig(classId);
    if (!room || !Array.isArray(seats)) return null;
    const numbers = seats.map(Number);
    if (numbers.length < MIN_MEMBERS || numbers.length > MAX_MEMBERS) return null;
    if (new Set(numbers).size !== numbers.length) return null;
    if (numbers.some((seat) => !room.validSeatNumbers.includes(seat))) return null;
    const sorted = [...numbers].sort((a, b) => a - b);
    const memberKeys = sorted.map((seat) => buildStudentKey(loadedConfig.academicYear, room.id, seat));
    if (memberKeys.some((key) => !key)) return null;
    return {
      academicYear: loadedConfig.academicYear,
      classId: room.id,
      seats: sorted,
      memberKeys,
      groupKey: `${loadedConfig.academicYear}-${room.id}-${sorted.map(formatSeat).join("-")}`
    };
  }

  // ---- 目前組別（存在這台裝置）----
  function isValidSaved(saved) {
    if (!saved || !Array.isArray(saved.seats) || !Array.isArray(saved.memberKeys) || !saved.sessionId) return null;
    const keys = saved.seats.map((seat) => buildStudentKey(saved.academicYear, saved.classId, seat));
    const groupKey = `${saved.academicYear}-${saved.classId}-${saved.seats.map(formatSeat).join("-")}`;
    if (keys.join() !== saved.memberKeys.join() || groupKey !== saved.groupKey || saved.backend !== backend.mode) return null;
    return saved;
  }

  function currentGroup() {
    return isValidSaved(readJson(STORAGE.group, null));
  }

  function updateGroupCache(sessionId, change) {
    const saved = currentGroup();
    if (!saved || saved.sessionId !== sessionId) return;
    saved.recorded = saved.recorded || {};
    change(saved);
    writeJson(STORAGE.group, saved);
  }

  function describeGroup(group = currentGroup()) {
    if (!group) return "";
    return `${group.classId} 班 ${group.seats.map(formatSeat).join("、")} 號`;
  }

  // 新的一組開始使用：在後端建立小組歷程，並清掉上一組的任務密碼狀態，避免紀錄混用。
  async function signIn(group) {
    if (!group || !createGroup(group.classId, group.seats)) return null;
    const session = await backend.startSession(group);
    const saved = { ...group, sessionId: session.sessionId, recorded: session.recorded || {}, progress: cleanProgress(session.progress), progressEpoch: cleanEpochs(session.epochs), sent: [],
      backend: backend.mode, signedInAt: new Date().toISOString() };
    writeJson(STORAGE.group, saved);
    removeKey(STORAGE.unlocks);
    removeKey(STORAGE.teacherPreview, window.sessionStorage);
    return saved;
  }

  // 結束本次使用／更換組員：先送出這一組尚未完成的紀錄，再清除本機狀態。
  async function signOut() {
    const group = currentGroup();
    try {
      await backend.endSession(group);
    } finally {
      removeKey(STORAGE.group);
      removeKey(STORAGE.unlocks);
    }
    return null;
  }

  // 任務密碼通過的狀態只屬於目前這一組（本機快取；後端另有自己的紀錄）。
  function readUnlocks() {
    const group = currentGroup();
    const saved = readJson(STORAGE.unlocks, null);
    if (!group || !saved || saved.sessionId !== group.sessionId || typeof saved.stages !== "object") return {};
    return saved.stages;
  }

  function isUnlocked(stage) {
    return readUnlocks()[stage] === true;
  }

  function unlock(stage) {
    const group = currentGroup();
    if (!group || !TASK_STAGES.includes(stage)) return false;
    writeJson(STORAGE.unlocks, { sessionId: group.sessionId, stages: { ...readUnlocks(), [stage]: true } });
    return true;
  }

  async function verifyTaskPassword(stage, classId, password) {
    const group = currentGroup();
    if (!group || group.classId !== String(classId)) {
      return { success: false, valid: false, message: "請先登記組員。" };
    }
    const result = await backend.verifyTaskPassword(stage, group, password);
    if (result?.valid) await refreshProgress(group);
    return result;
  }

  // 每次通過任務密碼進入任務時，重新讀取雲端小組進度：教師在後台重設後，仍登記中的平板也會從正確的關卡開始。
  // 重設次數相同時保留較多的關數（本機可能有尚未送達的進度）；重設次數改變時以雲端為準。讀不到時沿用本機資料。
  async function refreshProgress(group) {
    try {
      const cloud = await backend.readProgress(group);
      updateGroupCache(group.sessionId, (saved) => {
        const localEpochs = saved.progressEpoch || {};
        const local = cleanProgress(saved.progress);
        const merged = {};
        Object.keys(PROGRESS_FIELDS).forEach((field) => {
          const unit = PROGRESS_UNIT_OF[field];
          const value = cloud.epochs[unit] === (Number(localEpochs[unit]) || 0) ? Math.max(local[field] || 0, cloud.progress[field] || 0) : (cloud.progress[field] || 0);
          if (value > 0) merged[field] = value;
        });
        saved.progress = merged;
        saved.progressEpoch = cloud.epochs;
        if (saved.chromaWork && saved.chromaWork.chromaReset !== cloud.epochs.chroma) delete saved.chromaWork;
      });
    } catch (error) {
      /* 讀不到時沿用這台平板上的進度 */
    }
  }

  // ---- 教師預覽：只有通過教師驗證的教師截點頁可以開啟；不檢查任務密碼、不寫入學生紀錄 ----
  function isTeacherPreview() {
    return readJson(STORAGE.teacherPreview, false, window.sessionStorage) === true;
  }

  function enableTeacherPreview() {
    writeJson(STORAGE.teacherPreview, true, window.sessionStorage);
  }

  function disableTeacherPreview() {
    removeKey(STORAGE.teacherPreview, window.sessionStorage);
  }

  // ---- 小組進度：讀取與儲存（教師預覽與未登記身分時不讀寫）----
  function groupProgress(group = currentGroup()) {
    return group && !isTeacherPreview() ? cleanProgress(group.progress) : {};
  }

  // 完成小關卡時呼叫：先更新這台平板，再寫入雲端；只會增加，不會倒退。
  function saveProgress(field, value) {
    const group = currentGroup();
    if (!group || isTeacherPreview() || !(field in PROGRESS_FIELDS)) return Promise.resolve({ ok: false, reason: "skipped" });
    const next = Math.min(PROGRESS_FIELDS[field], Math.floor(Number(value)));
    if (!(next > (cleanProgress(group.progress)[field] || 0))) return Promise.resolve({ ok: true, reason: "unchanged" });
    updateGroupCache(group.sessionId, (saved) => { saved.progress = { ...cleanProgress(saved.progress), [field]: next }; });
    const epoch = Number(group.progressEpoch?.[PROGRESS_UNIT_OF[field]]) || 0;
    return backend.writeProgress(group, field, next, epoch).catch((error) => ({ ok: false, reason: error?.code || "write-failed" }));
  }

  // ---- 彩度作品：繳交與讀取（以目前登記的組員組合辨識，不以 iPad 辨識）----
  function workMeta(group) {
    const epoch = Number(group.progressEpoch?.chroma) || 0;
    return { epoch, id: chromaWorkId(group, epoch) };
  }

  // 繳交：成功（含「本組這一輪已繳交過」）時回傳作品；失敗時回傳原因與給學生看的說明，作品仍留在畫面上可再繳交。
  async function submitChromaWork({ title, cells }) {
    const group = currentGroup();
    if (!group) return { ok: false, reason: "no-group", message: "這台平板尚未登記組員，請回到首頁登記後再繳交。" };
    if (isTeacherPreview()) return { ok: false, reason: "teacher-preview", message: "教師預覽不會繳交作品。" };
    const name = String(title || "").trim();
    const encoded = encodeChromaCells(cells);
    if (name.length < 2 || name.length > CHROMA_WORK.titleMax || !encoded) {
      return { ok: false, reason: "invalid", message: `作品資料不完整：請填滿 ${CHROMA_WORK.cells} 格，作品名稱 2～${CHROMA_WORK.titleMax} 個字。` };
    }
    const { epoch, id } = workMeta(group);
    const fields = {
      academicYear: group.academicYear, classId: group.classId, seats: group.seats, memberKeys: group.memberKeys,
      groupId: progressId(group), title: name, cells: encoded, cols: CHROMA_WORK.cols, rows: CHROMA_WORK.rows,
      layout: CHROMA_WORK.layout, formatVersion: CHROMA_WORK.formatVersion, chromaReset: epoch, sessionId: group.sessionId
    };
    let result;
    try {
      result = await backend.submitChromaWork(group, { id, chromaReset: epoch, fields });
    } catch (error) {
      const denied = error?.code === "permission-denied";
      return { ok: false, reason: error?.code || "write-failed", message: denied
        ? "繳交未完成：本組的登記或彩度進度已變更（例如老師剛重設進度）。作品仍在畫面上，請先下載保存，再回首頁重新進入彩度任務。"
        : "繳交未完成：網路連線中斷或逾時。作品和組員資料都還在，請確認網路後再按一次「確認繳交作品」。" };
    }
    if (!result?.ok) return { ok: false, reason: result?.reason || "write-failed", message: result?.reason === "reset"
      ? "繳交未完成：老師已重設本組的彩度進度。作品仍在畫面上，請先下載保存，再回首頁重新進入彩度任務。"
      : "繳交未完成，請稍後再按一次「確認繳交作品」。" };
    const work = cleanWork(id, result.data);
    if (!work) return { ok: false, reason: "read-failed", message: "繳交結果無法確認，請再按一次「確認繳交作品」。" };
    updateGroupCache(group.sessionId, (saved) => { saved.chromaWork = work; });
    return { ok: true, existing: Boolean(result.existing), work };
  }

  // 讀取本組這一輪已繳交的作品（換 iPad、重新登記都從雲端讀回）；沒有作品時回傳 null，讀不到時拋出錯誤。
  async function readChromaWork() {
    const group = currentGroup();
    if (!group || isTeacherPreview()) return null;
    const { id } = workMeta(group);
    if (group.chromaWork?.id === id) return group.chromaWork;
    const work = cleanWork(id, await backend.readChromaWork(group, id));
    if (work) updateGroupCache(group.sessionId, (saved) => { saved.chromaWork = work; });
    return work;
  }

  // 已有進度時，開場動畫與任務引導頁直接帶到接續的頁面：
  // 教材遊戲未完成 → 遊戲頁（從第一個未完成的小關卡開始）；教材遊戲已完成但尚未闖關完成 → 驗收頁；全部完成 → 遊戲頁完成畫面。
  const INTRO_PAGES = ["opening.html", "hue-intro.html", "brightness-intro.html", "chroma-intro.html"];
  function resumeTarget(group, unit) {
    const routes = PROGRESS_UNITS[unit];
    const progress = groupProgress(group);
    if (!routes || !(progress[unit] > 0 || progress[unit + "Password"] > 0)) return null;
    if ((progress[unit] || 0) < PROGRESS_FIELDS[unit]) return routes.game;
    const gameDone = group.memberKeys.every((key) => (group.recorded?.[key] || []).includes(unit + CHECKPOINT_SUFFIX.gameDone));
    return gameDone ? routes.game : routes.password;
  }

  // ---- 學習紀錄：同一組同一個紀錄點只送一次；教師預覽與未登記身分時不記錄 ----
  function record(unit, checkpoint) {
    if (!UNITS[unit] || !CHECKPOINTS[checkpoint] || (unit === "elements" && checkpoint === "materialDone")) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    if (isTeacherPreview()) return Promise.resolve({ ok: false, reason: "teacher-preview" });
    const group = currentGroup();
    if (!group) return Promise.resolve({ ok: false, reason: "no-group" });
    const name = unit + CHECKPOINT_SUFFIX[checkpoint];
    if (backend.mode !== "mock" && (group.sent || []).includes(name)) return Promise.resolve({ ok: true, reason: "already-sent" });
    /* @local-only:start */
    if (backend.mode === "mock") {
      if (sentThisPage.has(name)) return Promise.resolve({ ok: true, reason: "already-sent" });
      sentThisPage.add(name);
    }
    /* @local-only:end */
    return backend.writeCheckpoint(group, unit, checkpoint).catch((error) => ({ ok: false, reason: error?.code || "write-failed" }));
  }
  /* @local-only:start */
  const sentThisPage = new Set();

  function records() {
    const list = readJson(STORAGE.records, []);
    return Array.isArray(list) ? list : [];
  }

  function clearRecords() {
    removeKey(STORAGE.records);
  }
  /* @local-only:end */

  // ---- 頁面進入檢查 ----
  const pageName = decodeURIComponent(window.location.pathname.split("/").pop() || "index.html");
  // 各頁小關卡的讀取與恢復（不修改頁面檔）：直接使用各頁原有的狀態變數與畫面函式，做法與各頁的教師截點相同。
  //   done()：目前已依序完成幾個小關卡；restore(n)：把前 n 個小關卡設為完成，停在第一個未完成的小關卡（全部完成時顯示完成畫面）。
  // 注意：以下名稱（completed、unlockedStep、completedLevels、state、stage…）是各頁自己的變數與函式，頁面改名時須一併更新。
  const leadingDone = (flags) => { let n = 0; while (n < flags.length && flags[n]) n++; return n; };
  const passwordAdapter = (field) => ({
    field,
    done: () => (stage >= 2 ? 1 : 0),
    restore: (n) => {
      if (n < 1) return;
      rewardPanel.classList.add("hidden");
      challengePanel.classList.remove("hidden");
      stage = 2;
      pickQuestion();
    }
  });
  const PROGRESS_PAGES = {
    "index01.html": {
      field: "hue",
      done: () => leadingDone(completed),
      restore: (n) => {
        completed = completed.map((_, index) => index < n);
        unlockedStep = n;
        currentStep = n; // 6 = 完成畫面（開鎖密碼與學習驗收鍵）
        render();
      }
    },
    "index02.html": {
      field: "brightness",
      done: () => leadingDone([0, 1, 2, 3].map((index) => completedLevels.has(index))),
      restore: (n) => {
        for (let index = 0; index < n; index++) completedLevels.add(index);
        for (let index = 0; index <= Math.min(n, levels.length - 1); index++) unlockedLevels.add(index);
        if (n >= levels.length) {
          currentLevelIndex = 0;
          renderLevel();
          showUnlockOverlay(); // 四關都完成：顯示開鎖密碼與「前往學習驗收」
        } else {
          currentLevelIndex = n;
          renderLevel();
        }
      }
    },
    "index03.html": {
      field: "chroma",
      done: () => leadingDone([state.l1Passed, state.l2Passed, state.l3Passed, state.l4Passed]),
      restore: (n) => {
        state.l1Passed = n >= 1;
        state.l2Passed = n >= 2;
        state.l3Passed = n >= 3;
        state.l4Passed = n >= 4;
        if (n >= 4) {
          // 已繳交的作品從雲端讀回後顯示（見 index03 的 loadSubmittedWork）；讀回前先隱藏下載鍵。
          document.getElementById("downloadBtn").hidden = true;
          renderResult();
          showScreen("result");
          if (typeof loadSubmittedWork === "function") loadSubmittedWork();
        } else {
          updateProgress();
          showScreen(`level${n + 1}`);
        }
      }
    },
    "hue-password.html": passwordAdapter("huePassword"),
    "brightness-password.html": passwordAdapter("brightnessPassword"),
    "chroma-password.html": passwordAdapter("chromaPassword")
  };

  function resumeProgress(adapter) {
    try {
      const saved = groupProgress()[adapter.field] || 0;
      if (saved > 0 && saved > adapter.done()) adapter.restore(saved);
    } catch (error) {
      console.warn("小組進度恢復失敗，從第一關開始。", error);
    }
    // 每完成一個小關卡就儲存：觀察頁面變化，已完成的關數增加時寫入（不必等到按 HOME）。
    let queued = false;
    const check = () => {
      queued = false;
      try {
        const done = adapter.done();
        if (done > (groupProgress()[adapter.field] || 0)) saveProgress(adapter.field, done);
      } catch (error) {
        /* 頁面尚未準備好時略過 */
      }
    };
    new MutationObserver(() => {
      if (!queued) { queued = true; window.setTimeout(check, 50); }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    check();
  }

  // 顯示 HOME 鍵的頁面（允許清單）：學生實際學習、遊戲操作及闖關驗收的 7 個頁面，說明見下方 mountHomeButton。
  const HOME_PAGES = ["index01.html", "index02.html", "index03.html", "hue-password.html", "brightness-password.html", "chroma-password.html", "elements-password.html"];

  // 共用平板：按瀏覽器「上一頁／下一頁」時，頁面可能直接從快取顯示（不重新執行進入檢查）。
  // 若這段期間已換組、結束使用或解鎖狀態改變，就重新載入，避免下一組看到前一組留下的畫面與作答狀態。
  // 使用雲端時，離開頁面已關閉連線（見 firebaseClient），從快取顯示的頁面無法送出紀錄，因此一律重新載入。
  const loadedState = () => JSON.stringify([currentGroup()?.sessionId || "", readUnlocks(), isTeacherPreview()]);
  const stateAtLoad = loadedState();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && (backend.mode !== "mock" || loadedState() !== stateAtLoad)) window.location.reload();
  });

  if (pageName === "teacher-checkpoints.html") {
    /* @local-only:start */
    if (backend.mode === "mock") {
      // 本機模擬模式沒有教師登入，教師截點頁直接視為教師預覽。
      enableTeacherPreview();
    } else
    /* @local-only:end */
    if (!isTeacherPreview()) {
      // 正式版：須先在教師後台以 Google 教師帳號登入。
      window.location.replace("teacher.html");
    }
  }

  const page = PAGES[pageName];
  if (page && !isTeacherPreview()) {
    // 教師用的網址參數（直接跳到某一節）只在教師預覽時有效。
    const url = new URL(window.location.href);
    if (TEACHER_URL_PARAMS.some((name) => url.searchParams.has(name))) {
      TEACHER_URL_PARAMS.forEach((name) => url.searchParams.delete(name));
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (!currentGroup() || !isUnlocked(page.requires)) {
      window.location.replace("index.html");
    } else {
      const resumeTo = INTRO_PAGES.includes(pageName) ? resumeTarget(currentGroup(), page.unit) : null;
      if (resumeTo) {
        window.location.replace(resumeTo);
      } else {
        if (backend.mode !== "mock") firebaseClient().catch(() => {}); // 啟動後自動補送上一頁尚未送出的紀錄
        if (page.start) record(page.unit, "start");
        if (HOME_PAGES.includes(pageName)) {
          if (document.body) mountHomeButton(); else document.addEventListener("DOMContentLoaded", mountHomeButton, { once: true });
        }
        if (PROGRESS_PAGES[pageName]) document.addEventListener("DOMContentLoaded", () => resumeProgress(PROGRESS_PAGES[pageName]), { once: true });
      }
    }
  }

  // HOME 鍵（右上角）只出現在學生實際學習、遊戲操作及闖關驗收的 7 個頁面（允許清單）；開場動畫與任務引導頁不顯示。
  // 按下後返回任務首頁，保留目前組員身分與已通過的任務密碼，不寫入任何紀錄；更換組員與結束使用統一在任務首頁操作。
  // 已完成的小關卡會保留，尚未完成的小關卡離開後需重新操作，因此先確認，避免誤觸。各頁下方已有學習驗收鍵與作答按鈕，因此放在右上角；
  // 層級低於各頁過關提示視窗（z-index 9999）。
  function mountHomeButton() {
    if (document.querySelector("#cg2HomeButton")) return;
    const style = document.createElement("style");
    style.textContent = "#cg2HomeButton{position:fixed;z-index:9000;right:max(10px,env(safe-area-inset-right));top:max(10px,env(safe-area-inset-top));display:flex;align-items:center;gap:6px;min-height:44px;border:1px solid #ffffff80;border-radius:999px;padding:8px 16px;background:#020617d9;color:#fff;font:800 15px/1.2 'Microsoft JhengHei','Noto Sans TC',system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px #0005;-webkit-tap-highlight-color:transparent}"
      + "#cg2HomeButton svg{width:20px;height:20px;flex:none}";
    const home = Object.assign(document.createElement("button"), { id: "cg2HomeButton", type: "button" });
    home.setAttribute("aria-label", "返回任務首頁");
    home.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v10h13V10"/><path d="M10 20v-5h4v5"/></svg><span>HOME</span>';
    home.onclick = () => {
      if (!window.confirm("確定返回任務首頁？已完成的關卡會保留，尚未完成的關卡下次需重新操作。")) return;
      window.location.href = "index.html";
    };
    // 頁面最上方留出 HOME 鍵的高度，開啟頁面時不會蓋住標題與標籤。
    const spacer = document.createElement("div");
    spacer.style.height = "56px";
    spacer.setAttribute("aria-hidden", "true");
    document.head.append(style);
    document.body.prepend(spacer);
    document.body.append(home);
  }

  window.ColorLearning = Object.freeze({
    UNITS,
    CHECKPOINTS,
    TASK_STAGES,
    MIN_MEMBERS,
    MAX_MEMBERS,
    DEFAULT_MEMBERS,
    backendMode: backend.mode,
    firebaseAppConfig: () => (/* @local-only:start */ backend.mode === "emulator" ? { ...EMULATOR_CONFIG, emulator: true } : /* @local-only:end */ backend.mode === "firebase" ? { ...settings.config, emulator: false } : null),
    loadConfig,
    classConfig,
    formatSeat,
    buildStudentKey,
    createGroup,
    currentGroup,
    describeGroup,
    signIn,
    signOut,
    activeElsewhere: (group) => (group ? backend.activeElsewhere(group) : Promise.resolve([])),
    isUnlocked,
    unlock,
    verifyTaskPassword,
    isTeacherPreview,
    enableTeacherPreview,
    disableTeacherPreview,
    record,
    groupProgress: () => groupProgress(),
    saveProgress,
    CHROMA_WORK,
    encodeChromaCells,
    decodeChromaCells,
    chromaCellColor,
    submitChromaWork,
    readChromaWork,
    /* @local-only:start */ records, clearRecords, /* @local-only:end */
  });
})();
