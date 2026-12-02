// Google Tasks のボードで、リストの列をドラッグして別の列の「下」にも置けるようにする。
//   - ボードの下半分にドロップ → そのボードの下に重ねる（青い横線が出る）
//   - ボードの上半分にドロップ → Google 標準の横の並び替え（そのまま）
// 横の順番は Google Tasks 自身に保存させ、「どの列が上の列に重なっているか」だけを
// リスト名で localStorage に保存する。
//
// 拡張機能の content script としても、ページ上で直接実行（ブックマークレット等）しても動く。

(() => {
  // 2回実行されても、イベントが二重に付かないようにする
  if (window.__tasksBoardStack) return;
  window.__tasksBoardStack = true;

  /* ---------- 設定 ---------- */

  const GAP = 8; // 重ねた列どうしの上下のすき間(px)
  const STORAGE_KEY = "tbt-stacked"; // 「左の列の下に重ねる」リスト名の一覧
  const BOARD = ".NbVwSc"; // 列が横に並んでいる要素（Google が自動生成したクラス名）
  const LINE_COLOR = "#8ab4f8"; // 下に重ねるときの線
  const LINE_THICKNESS = 4;

  /* ---------- 保存 ---------- */

  // 毎回 localStorage を読まず、メモリに持っておく
  const stacked = new Set(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"));

  // グループの形から保存し直す。ボードに出ている列だけ更新し、非表示のリストの設定は残す
  function saveGroups(groups) {
    for (const g of groups) g.forEach((c, i) => (i ? stacked.add(titleOf(c)) : stacked.delete(titleOf(c))));
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...stacked]));
  }

  /* ---------- DOM の読み取り ---------- */

  const getBoard = () => document.querySelector(BOARD);
  const getCols = () => [...(getBoard()?.children ?? [])].filter((c) => c.querySelector("h2"));
  const titleOf = (col) => col.querySelector("h2").textContent.trim();
  const headerOf = (col) => col.querySelector("h2").parentElement; // リスト名の行
  const rectOf = (el) => el.getBoundingClientRect();
  const outerWidthOf = (el) => el.offsetWidth + (parseFloat(getComputedStyle(el).marginRight) || 0);

  // 並びを「縦の列（グループ）」の配列にする。例: [[今日, おつかい], [大学生], ...]
  function toGroups(cols) {
    const groups = [];
    for (const col of cols) {
      if (stacked.has(titleOf(col)) && groups.length) groups.at(-1).push(col);
      else groups.push([col]); // 先頭の列は重ねられない
    }
    return groups;
  }

  // 列 col を抜いたグループの配列
  const groupsWithout = (col) => toGroups(getCols()).map((g) => g.filter((c) => c !== col)).filter((g) => g.length);

  /* ---------- レイアウト（重ねて表示する） ---------- */

  let suspended = false; // 下に重ねるドロップの処理中はレイアウトを触らない

  // 値が変わったときだけ書く（同じ値の書き込みでも再計算の原因になる）
  function setMargin(col, left = "", top = "") {
    if (col.style.marginLeft !== left) col.style.marginLeft = left;
    if (col.style.marginTop !== top) col.style.marginTop = top;
  }

  function applyLayout() {
    if (suspended) return;
    const cols = getCols();
    watchResize(cols);

    // 先にサイズを全部読んでから、まとめて書く（交互にすると毎回レイアウト計算が走って重い）
    const sizes = new Map(cols.map((c) => [c, { w: outerWidthOf(c), h: c.offsetHeight }]));

    for (const [top, ...below] of toGroups(cols)) {
      setMargin(top);
      let height = sizes.get(top).h;
      for (const col of below) {
        // 左にマイナスマージンで1列分戻し、上の列の高さ分だけ下げる
        setMargin(col, `-${sizes.get(top).w}px`, `${height + GAP}px`);
        height += GAP + sizes.get(col).h;
      }
    }
  }

  // 描画の前に反映する（requestAnimationFrame だと1フレーム遅れて列がガタつく）
  let pending = false;
  function scheduleLayout() {
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      applyLayout();
    });
  }

  // 列の高さが変わったら（タスクの追加など）並べ直す
  const resizeObserver = new ResizeObserver(scheduleLayout);
  const watched = new WeakSet();
  function watchResize(cols) {
    for (const col of cols) {
      if (watched.has(col)) continue;
      resizeObserver.observe(col);
      watched.add(col);
    }
  }

  // ページは後から描画され、作り直されることもあるので、ボードに関係する変化を見張る
  new MutationObserver((mutations) => {
    const board = getBoard();
    if (!board || mutations.some((m) => board.contains(m.target) || m.target.contains(board))) {
      scheduleLayout();
    }
  }).observe(document.body, { childList: true, subtree: true });

  /* ---------- 下に重ねる位置を示す線 ---------- */

  const line = document.createElement("div");
  line.style.cssText = `position:fixed;z-index:9999;pointer-events:none;height:${LINE_THICKNESS}px;border-radius:${LINE_THICKNESS / 2}px;background:${LINE_COLOR}`;

  // 下に重ねるときは、横の並び替え用の Google 標準の線を隠す
  const hideNativeLine = document.createElement("style");
  hideNativeLine.textContent = `${BOARD} > :not(:has(h2)) { visibility: hidden !important; }`;

  // r: 上になる列の位置。null なら線を消して Google 標準の線に戻す
  function showStackLine(r) {
    if (!r) {
      line.remove();
      hideNativeLine.remove();
      return;
    }
    Object.assign(line.style, { left: `${r.left}px`, top: `${r.bottom + GAP / 2 - LINE_THICKNESS / 2}px`, width: `${r.width}px` });
    if (!line.isConnected) {
      document.head.append(hideNativeLine);
      document.body.append(line);
    }
  }

  /* ---------- 下に重ねる位置の決定 ---------- */

  const HERE = {}; // 「ここに入れる」目印

  // ボードの下半分（またはその下の空き）にマウスがあれば、
  // { rect: 上になる列の位置, groups: ドロップ後のグループ配列 } を返す。上半分なら null（横の並び替え）
  function planStack(dragCol, x, y) {
    const groups = toGroups(getCols());
    const g = groups.find(([top]) => x >= rectOf(top).left && x < rectOf(top).left + outerWidthOf(top));
    if (!g) return null;
    // マウスの位置にある（または真上の）ボード。つかんでいる列自身は飛ばす
    const at = g.findLastIndex((c) => c !== dragCol && rectOf(c).top <= y);
    if (at === -1) return null;
    const rect = rectOf(g[at]);
    if (y < rect.top + rect.height / 2) return null;

    // 目印の位置に入れ、元の位置からは抜く
    g.splice(at + 1, 0, HERE);
    return {
      rect,
      groups: groups.map((g) => g.filter((c) => c !== dragCol).map((c) => (c === HERE ? dragCol : c))).filter((g) => g.length),
    };
  }

  /* ---------- 下に重ねるドロップの実行 ---------- */

  let synthetic = false; // 自分で発生させたイベントは無視する

  function fireMouse(type, x, y) {
    const el = document.elementFromPoint(x, y) || document.body;
    synthetic = true;
    el.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, button: 0, buttons: type === "mouseup" ? 0 : 1,
    }));
    synthetic = false;
  }

  // 横の順番は Google に保存させたいので、Google のドロップ処理に「上になる列のすぐ右」を渡す。
  // 重ねたままだと同じ縦の列の中の位置を指定できないので、一時的に重ねを外して位置を渡す
  function dropUnder(dragCol, groups) {
    const flat = groups.flat();
    const prev = flat[flat.indexOf(dragCol) - 1]; // 重ねるときは必ず上の列がある（planStack で自分自身は飛ばしている）

    suspended = true;
    getCols().forEach((c) => setMargin(c)); // 描画前に戻すので画面には出ない
    const r = rectOf(prev);
    const x = r.left + r.width * 0.75; // 列の右半分 = その列の後ろ
    const y = rectOf(getBoard()).top + 20;
    fireMouse("mousemove", x, y);

    // Google は位置を次のフレームの頭で計算するので、その直後（同じフレーム・描画前）にドロップする
    requestAnimationFrame(() => {
      fireMouse("mouseup", x, y);
      saveGroups(groups);
      suspended = false;
      applyLayout();
    });
  }

  /* ---------- マウスイベント ---------- */

  let drag = null; // { col, x0, y0, bodyClass, moved }

  window.addEventListener("mousedown", (e) => {
    if (synthetic || e.button !== 0) return;
    const col = getCols().find((c) => c.contains(e.target));
    if (!col || !headerOf(col).contains(e.target)) return; // リスト名の行をつかんだときだけ
    drag = { col, x0: e.clientX, y0: e.clientY, bodyClass: document.body.className, moved: false };
  }, true);

  window.addEventListener("mousemove", (e) => {
    if (synthetic || !drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 5) return;
    drag.moved = true;
    showStackLine(planStack(drag.col, e.clientX, e.clientY)?.rect ?? null);
  }, true);

  window.addEventListener("mouseup", (e) => {
    if (synthetic || !drag) return;
    const d = drag;
    drag = null;
    showStackLine(null);

    // クリックだけのとき・Google 側のドラッグが始まっていないときは何もしない
    // （Google のドラッグ中は body のクラスが1つ増えるのを目印にする）
    if (!d.moved || document.body.className === d.bodyClass) return;

    const plan = planStack(d.col, e.clientX, e.clientY);
    if (plan) {
      e.stopImmediatePropagation(); // 本物の mouseup は Google に渡さない
      dropUnder(d.col, plan.groups);
    } else {
      // 横の並び替えは Google にそのまま任せる。つかんだ列は独立した列になり、その下にあった列は繰り上がる
      saveGroups([...groupsWithout(d.col), [d.col]]);
      scheduleLayout();
    }
  }, true);

  scheduleLayout();
})();
