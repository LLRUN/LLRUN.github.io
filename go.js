/*
 * go.js —— 19 路围棋：规则引擎 + 本机双人对弈界面
 *
 * 结构：
 *   1. GoEngine：纯规则（落子 / 提子 / 打劫 / 禁入点 / 停一手 / 悔棋 / 认输 / 数子），
 *      完全不碰 DOM，可以直接在 Node 里单测。
 *   2. initUI：把 GoEngine 接到 go.html 的 SVG 棋盘和右侧面板上。
 *
 * 坐标约定：x 从左到右 0..18，y 从上到下 0..18（y=0 是棋盘最上面一行）。
 * 显示坐标：列用 A..T（跳过 I），行用 19..1。
 */
(function (global) {
  'use strict';

  var BOARD_SIZE = 19;
  var LETTERS = 'ABCDEFGHJKLMNOPQRST'; // 19 列，按围棋惯例跳过 I
  var DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  /* ============================ 规则引擎 ============================ */

  /**
   * 创建一局棋的规则状态。
   * @param {number} [size=19] 棋盘路数
   * @param {number} [komi=6.5] 贴目（终局时加给白方）
   */
  function GoEngine(size, komi) {
    this.size = size || BOARD_SIZE;
    this.komi = (komi === undefined || komi === null || isNaN(komi)) ? 6.5 : Number(komi);
    this.reset();
  }

  /**
   * 清空盘面与计数，回到开局状态（保留 size 与 komi）。
   * @returns {void}
   * 易错点：这里重设 board / turn / ko / passes / over，但不会改 komi ——
   *         想改贴目直接改 engine.komi，或重新 new 一个引擎。
   */
  GoEngine.prototype.reset = function () {
    this.board = new Uint8Array(this.size * this.size); // 0 空 / 1 黑 / 2 白
    this.turn = 1;
    this.captures = { 1: 0, 2: 0 }; // captures[color] = 该颜色提掉的对方子数
    this.history = [];              // 每手一条，含撤销用的 snapshot
    this.ko = -1;                   // 被禁止立即回提的点（线性下标），-1 = 无
    this.passes = 0;                // 连续停一手次数，到 2 就终局
    this.over = false;
    this.result = null;             // 终局说明文字
    this.last = null;               // 最近一手 {x, y}，停一手后为 null
  };

  /**
   * 把 (x,y) 转成线性下标。
   * @param {number} x 列 0..size-1
   * @param {number} y 行 0..size-1
   * @returns {number}
   * 易错点：调用前必须先判越界 —— 负数会算到上一行末尾去。
   */
  GoEngine.prototype.idx = function (x, y) {
    return y * this.size + x;
  };

  /**
   * 读 (x,y) 处的棋子颜色。
   * @param {number} x 列
   * @param {number} y 行
   * @returns {number} 0 空 / 1 黑 / 2 白；越界返回 -1
   */
  GoEngine.prototype.get = function (x, y) {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return -1;
    return this.board[this.idx(x, y)];
  };

  /**
   * 求 (x,y) 所在同色棋块的全部点和气。
   * @param {Uint8Array} board 盘面数组（可以传副本，用于落子前的模拟）
   * @param {number} x 起点列
   * @param {number} y 起点行
   * @param {number} color 1 黑 / 2 白
   * @returns {{points:number[], liberties:Set<number>}} points 为同色连通点的下标，liberties 为气（空点下标）
   * 易错点：① 只从同色相邻点扩散，不要越界；② 气是相邻的“空点”，必须用 Set 去重。
   */
  GoEngine.prototype.group = function (board, x, y, color) {
    var size = this.size;
    var start = this.idx(x, y);
    var points = [start];
    var seen = new Set([start]);
    var liberties = new Set();
    var stack = [[x, y]];
    while (stack.length) {
      var p = stack.pop();
      for (var d = 0; d < 4; d++) {
        var nx = p[0] + DIRS[d][0];
        var ny = p[1] + DIRS[d][1];
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        var ni = ny * size + nx;
        if (board[ni] === 0) {
          liberties.add(ni);
        } else if (board[ni] === color && !seen.has(ni)) {
          seen.add(ni);
          points.push(ni);
          stack.push([nx, ny]);
        }
      }
    }
    return { points: points, liberties: liberties };
  };

  /**
   * 保存当前完整状态，供悔棋恢复。
   * @returns {object} 快照对象（board 是拷贝，不会与后续落子互相影响）
   */
  GoEngine.prototype._snapshot = function () {
    return {
      board: this.board.slice(),
      turn: this.turn,
      captures: { 1: this.captures[1], 2: this.captures[2] },
      ko: this.ko,
      passes: this.passes,
      over: this.over,
      result: this.result,
      last: this.last
    };
  };

  /**
   * 用快照把状态恢复回去。
   * @param {object} s _snapshot 产生的快照
   * @returns {void}
   */
  GoEngine.prototype._restore = function (s) {
    this.board = s.board;
    this.turn = s.turn;
    this.captures = s.captures;
    this.ko = s.ko;
    this.passes = s.passes;
    this.over = s.over;
    this.result = s.result;
    this.last = s.last;
  };

  /**
   * 尝试在当前手方 (x,y) 落子。
   * @param {number} x 列
   * @param {number} y 行
   * @returns {{ok:boolean, reason?:string, captured?:number[][]}} 成功时 captured 为被提子的坐标列表
   * 易错点（顺序不能乱）：
   *   ① 先判终局 / 越界 / 已有子 / 打劫点；
   *   ② 在盘面副本上落子，先提掉没气的对方棋块，再查自己有没有气 ——
   *      顺序反了会把“提掉对方后自己就活了”的正常着法误判成自杀；
   *   ③ 只有「提掉恰好 1 子，且自己这块棋也只有 1 口气」时才形成打劫。
   */
  GoEngine.prototype.play = function (x, y) {
    if (this.over) return { ok: false, reason: '对局已结束' };
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return { ok: false, reason: '超出棋盘' };
    var i = this.idx(x, y);
    if (this.board[i] !== 0) return { ok: false, reason: '这里已经有棋子了' };
    if (this.ko === i) return { ok: false, reason: '打劫：不能立刻提回这一点' };

    var color = this.turn;
    var opp = 3 - color;
    var board = this.board.slice();
    board[i] = color;

    // ① 先提对方无气棋块
    var captured = [];
    for (var d = 0; d < 4; d++) {
      var nx = x + DIRS[d][0];
      var ny = y + DIRS[d][1];
      if (nx < 0 || ny < 0 || nx >= this.size || ny >= this.size) continue;
      if (board[ny * this.size + nx] !== opp) continue;
      var og = this.group(board, nx, ny, opp);
      if (og.liberties.size === 0) {
        for (var k = 0; k < og.points.length; k++) {
          var pi = og.points[k];
          board[pi] = 0;
          captured.push([pi % this.size, Math.floor(pi / this.size)]);
        }
      }
    }

    // ② 再查自己是否有气
    var own = this.group(board, x, y, color);
    if (own.liberties.size === 0) return { ok: false, reason: '禁入点：下这里会被提光（自杀）' };

    // ③ 提交
    this.history.push({
      type: 'move', x: x, y: y, color: color, captured: captured,
      snapshot: this._snapshot()
    });
    this.board = board;
    this.captures[color] += captured.length;
    this.last = { x: x, y: y };
    this.ko = (captured.length === 1 && own.points.length === 1 && own.liberties.size === 1)
      ? this.idx(captured[0][0], captured[0][1])
      : -1;
    this.passes = 0;
    this.turn = opp;
    return { ok: true, captured: captured };
  };

  /**
   * 当前手方停一手。连续两次停一手 → 终局并按数子法计分。
   * @returns {{ok:boolean, reason?:string, ended:boolean, result?:string}}
   * 易错点：停一手会清掉打劫点（规则上停一手后打劫限制解除）。
   */
  GoEngine.prototype.pass = function () {
    if (this.over) return { ok: false, reason: '对局已结束', ended: true };
    var color = this.turn;
    this.history.push({ type: 'pass', color: color, snapshot: this._snapshot() });
    this.ko = -1;
    this.last = null;
    this.passes += 1;
    this.turn = 3 - color;
    var ended = false;
    if (this.passes >= 2) {
      this.over = true;
      this.result = this.score().text;
      ended = true;
    }
    return { ok: true, ended: ended, result: this.result };
  };

  /**
   * 悔棋：撤销最近一手（落子或停一手）。
   * @returns {object|null} 被撤销的那手记录；没有手数可撤时返回 null
   * 易错点：终局后悔棋会把 over / result 一起恢复成终局前状态（靠 snapshot）。
   */
  GoEngine.prototype.undo = function () {
    var h = this.history.pop();
    if (!h) return null;
    this._restore(h.snapshot);
    return h;
  };

  /**
   * 当前手方认输。
   * @returns {{ok:boolean, reason?:string, result?:string}}
   * 易错点：对局已结束时不再接受认输。
   */
  GoEngine.prototype.resign = function () {
    if (this.over) return { ok: false, reason: '对局已结束' };
    var loser = this.turn === 1 ? '黑' : '白';
    var winner = this.turn === 1 ? '白' : '黑';
    this.over = true;
    this.result = loser + '方认输，' + winner + '方胜';
    return { ok: true, result: this.result };
  };

  /**
   * 数子法（中国规则）粗算：活子 + 围住的空点；白方另加贴目。
   * @returns {{black:number, white:number, blackStones:number, whiteStones:number, blackTerritory:number, whiteTerritory:number, neutral:number, komi:number, winner:string, margin:number, text:string}}
   * 易错点：盘上的死子不会被自动提掉，会按活子算进其颜色 ——
   *         终局停一手之前请先把死子提干净，否则数出来的目数会偏。
   */
  GoEngine.prototype.score = function () {
    var size = this.size;
    var n = size * size;
    var board = this.board;
    var blackStones = 0, whiteStones = 0;
    for (var i = 0; i < n; i++) {
      if (board[i] === 1) blackStones++;
      else if (board[i] === 2) whiteStones++;
    }

    var visited = new Uint8Array(n);
    var blackTerritory = 0, whiteTerritory = 0, neutral = 0;
    for (var s = 0; s < n; s++) {
      if (board[s] !== 0 || visited[s]) continue;
      var stack = [s];
      visited[s] = 1;
      var area = 0;
      var touchBlack = false, touchWhite = false;
      while (stack.length) {
        var p = stack.pop();
        area++;
        var px = p % size, py = Math.floor(p / size);
        for (var d = 0; d < 4; d++) {
          var nx = px + DIRS[d][0], ny = py + DIRS[d][1];
          if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          var ni = ny * size + nx;
          if (board[ni] === 0) {
            if (!visited[ni]) { visited[ni] = 1; stack.push(ni); }
          } else if (board[ni] === 1) touchBlack = true;
          else if (board[ni] === 2) touchWhite = true;
        }
      }
      if (touchBlack && !touchWhite) blackTerritory += area;
      else if (touchWhite && !touchBlack) whiteTerritory += area;
      else neutral += area;
    }

    var komi = this.komi;
    var black = blackStones + blackTerritory;
    var white = whiteStones + whiteTerritory + komi;
    var winner = black > white ? '黑' : '白';
    var margin = Math.abs(black - white);
    var text = '终局（数子法）：黑 ' + black + ' 子，白 ' + white + ' 子（含贴目 ' + komi +
      '）—— ' + winner + '方胜 ' + margin + ' 子';
    return {
      black: black, white: white,
      blackStones: blackStones, whiteStones: whiteStones,
      blackTerritory: blackTerritory, whiteTerritory: whiteTerritory,
      neutral: neutral, komi: komi, winner: winner, margin: margin, text: text
    };
  };

  /**
   * 坐标转显示名，例如 (3,3) -> D16。
   * @param {number} x 列
   * @param {number} y 行（y=0 对应最上面一行 19）
   * @returns {string}
   */
  GoEngine.prototype.coordName = function (x, y) {
    return LETTERS[x] + (this.size - y);
  };

  /* ============================ 界面 ============================ */

  /**
   * 把秒数格式化为 mm:ss。
   * @param {number} sec 秒
   * @returns {string}
   */
  function fmtTime(sec) {
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /**
   * 初始化对弈界面：把 GoEngine 接到 SVG 棋盘和右侧面板。
   * @returns {void}
   * 易错点：
   *   ① SVG 是 viewBox 0..100 的坐标系，点击坐标要用 getBoundingClientRect 换算，
   *      不能直接用 clientX；
   *   ② 本脚本以 defer 加载，执行时 DOM 已就绪；
   *   ③ 非 19 路棋盘时步长会变（这里固定 19 路，步长 5）。
   */
  function initUI() {
    var svg = document.getElementById('go-board');
    if (!svg) return;

    var stonesLayer = document.getElementById('go-stones');
    var labelsLayer = document.getElementById('go-labels');
    var statusEl = document.getElementById('go-status');
    var moveList = document.getElementById('move-list');
    var infoMoves = document.getElementById('info-moves');
    var infoTime = document.getElementById('info-time');
    var infoTurn = document.getElementById('info-turn');
    var infoCaptures = document.getElementById('info-captures');
    var komiInput = document.getElementById('komi');
    var btnStart = document.getElementById('btn-start');
    var btnPass = document.getElementById('btn-pass');
    var btnUndo = document.getElementById('btn-undo');
    var btnResign = document.getElementById('btn-resign');
    var ns = 'http://www.w3.org/2000/svg';

    var engine = new GoEngine(19, 6.5);
    var timer = { seconds: 0, handle: null };

    /**
     * 在棋盘四周画出列字母与行号（只画一次，位置由步长 5 决定）。
     * @returns {void}
     */
    function drawLabels() {
      if (!labelsLayer) return;
      var frag = document.createDocumentFragment();
      for (var x = 0; x < 19; x++) {
        var t = document.createElementNS(ns, 'text');
        t.setAttribute('x', String(5 + x * 5));
        t.setAttribute('y', '2.3');
        t.setAttribute('text-anchor', 'middle');
        t.textContent = LETTERS[x];
        frag.appendChild(t);
      }
      for (var y = 0; y < 19; y++) {
        var n = document.createElementNS(ns, 'text');
        n.setAttribute('x', '1.8');
        n.setAttribute('y', String(5 + y * 5 + 0.8));
        n.setAttribute('text-anchor', 'middle');
        n.textContent = String(19 - y);
        frag.appendChild(n);
      }
      labelsLayer.appendChild(frag);
    }

    /**
     * 按当前 engine 盘面重画所有棋子与最后一手标记。
     * @returns {void}
     * 易错点：清空用 replaceChildren / innerHTML = ''，再逐个 createElementNS 重建 ——
     *         标签必须用 SVG 命名空间，否则浏览器不显示。
     */
    function renderStones() {
      stonesLayer.innerHTML = '';
      for (var y = 0; y < engine.size; y++) {
        for (var x = 0; x < engine.size; x++) {
          var c = engine.get(x, y);
          if (!c) continue;
          var circle = document.createElementNS(ns, 'circle');
          circle.setAttribute('class', 'stone');
          circle.setAttribute('cx', String(5 + x * 5));
          circle.setAttribute('cy', String(5 + y * 5));
          circle.setAttribute('r', '2.15');
          if (c === 1) {
            circle.setAttribute('fill', '#111413');
          } else {
            circle.setAttribute('fill', '#f7f7f5');
            circle.setAttribute('stroke', '#111413');
            circle.setAttribute('stroke-width', '0.25');
          }
          stonesLayer.appendChild(circle);
        }
      }
      if (engine.last) {
        var ring = document.createElementNS(ns, 'circle');
        ring.setAttribute('class', 'last-marker');
        ring.setAttribute('cx', String(5 + engine.last.x * 5));
        ring.setAttribute('cy', String(5 + engine.last.y * 5));
        ring.setAttribute('r', '1.05');
        ring.setAttribute('fill', 'none');
        ring.setAttribute('stroke', '#0f6b5c');
        ring.setAttribute('stroke-width', '0.45');
        stonesLayer.appendChild(ring);
      }
    }

    /**
     * 重建走子记录列表。
     * @returns {void}
     * 易错点：每项用 textContent 写入，不要拼 innerHTML（避免坐标/文本被解析成标签）。
     */
    function renderMoves() {
      moveList.innerHTML = '';
      if (!engine.history.length) {
        var empty = document.createElement('li');
        empty.textContent = '尚无着法';
        moveList.appendChild(empty);
        return;
      }
      engine.history.forEach(function (h, i) {
        var li = document.createElement('li');
        var who = h.color === 1 ? '黑' : '白';
        var text = (i + 1) + '. ' + who + ' ';
        if (h.type === 'pass') {
          text += '停一手';
        } else {
          text += engine.coordName(h.x, h.y);
          if (h.captured && h.captured.length) text += ' · 提 ' + h.captured.length + ' 子';
        }
        li.textContent = text;
        moveList.appendChild(li);
      });
      moveList.scrollTop = moveList.scrollHeight;
    }

    /**
     * 更新右侧「对局信息」：手数、用时、轮到谁、提子数。
     * @returns {void}
     */
    function updateInfo() {
      infoMoves.textContent = String(engine.history.length);
      infoTime.textContent = fmtTime(timer.seconds);
      infoTurn.textContent = engine.over ? '—' : (engine.turn === 1 ? '黑棋' : '白棋');
      infoCaptures.textContent = '黑 ' + engine.captures[1] + ' · 白 ' + engine.captures[2];
    }

    /**
     * 统一的界面刷新入口。
     * @returns {void}
     */
    function renderAll() {
      renderStones();
      renderMoves();
      updateInfo();
    }

    /**
     * 在状态条上显示一句话（同时进入 aria-live 播报）。
     * @param {string} text
     * @returns {void}
     */
    function setStatus(text) {
      if (statusEl) statusEl.textContent = text;
    }

    /**
     * 启动计时器（仅在第一次动作时启动，重复调用不会叠加）。
     * @returns {void}
     */
    function startTimer() {
      if (timer.handle) return;
      timer.handle = setInterval(function () {
        if (engine.over) return;
        timer.seconds += 1;
        updateInfo();
      }, 1000);
    }

    /**
     * 重置计时器与显示。
     * @returns {void}
     */
    function resetTimer() {
      if (timer.handle) { clearInterval(timer.handle); timer.handle = null; }
      timer.seconds = 0;
      updateInfo();
    }

    /**
     * 处理棋盘点击：把屏幕坐标换算成最近的交叉点，再交给 engine.play。
     * @param {MouseEvent} ev 点击事件
     * @returns {void}
     * 易错点：先按 svg 的宽高缩放到 viewBox(0..100)，再解出 x/y；
     *         离交叉点太远（> 2.6 个 viewBox 单位）就忽略，避免误点。
     */
    function onBoardClick(ev) {
      var rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var px = (ev.clientX - rect.left) / rect.width * 100;
      var py = (ev.clientY - rect.top) / rect.height * 100;
      var x = Math.round((px - 5) / 5);
      var y = Math.round((py - 5) / 5);
      if (x < 0 || x > 18 || y < 0 || y > 18) return;
      var dx = px - (5 + x * 5);
      var dy = py - (5 + y * 5);
      if (Math.sqrt(dx * dx + dy * dy) > 2.6) return;
      makeMove(x, y);
    }

    /**
     * 执行一手落子并更新界面与状态条。
     * @param {number} x 列
     * @param {number} y 行
     * @returns {void}
     */
    function makeMove(x, y) {
      var color = engine.turn;
      var res = engine.play(x, y);
      if (!res.ok) { setStatus(res.reason); return; }
      startTimer();
      var msg = (color === 1 ? '黑' : '白') + ' ' + engine.coordName(x, y) + ' 落子';
      if (res.captured.length) msg += '，提 ' + res.captured.length + ' 子';
      if (engine.over) msg = '';
      setStatus(msg + (engine.over ? '' : '。轮到' + (engine.turn === 1 ? '黑' : '白') + '方。'));
      renderAll();
    }

    /**
     * 停一手；双停后把终局结果写进状态条。
     * @returns {void}
     */
    function doPass() {
      var color = engine.turn;
      var res = engine.pass();
      if (!res.ok) { setStatus(res.reason); return; }
      startTimer();
      if (res.ended) {
        setStatus(res.result);
        renderAll();
        return;
      }
      setStatus((color === 1 ? '黑' : '白') + '方停一手。轮到' + (engine.turn === 1 ? '黑' : '白') + '方。');
      renderAll();
    }

    /**
     * 悔棋；撤销后刷新界面并提示撤了哪一手。
     * @returns {void}
     */
    function doUndo() {
      var h = engine.undo();
      if (!h) { setStatus('没有可以悔的棋了。'); return; }
      var what = h.type === 'pass' ? '停一手' : engine.coordName(h.x, h.y);
      setStatus('已悔棋：撤销 ' + (h.color === 1 ? '黑' : '白') + ' ' + what + '。轮到' +
        (engine.turn === 1 ? '黑' : '白') + '方。');
      renderAll();
    }

    /**
     * 认输：当前手方认输，先确认再执行。
     * @returns {void}
     */
    function doResign() {
      if (engine.over) { setStatus('对局已经结束了，点「开始对局」开新局。'); return; }
      var who = engine.turn === 1 ? '黑' : '白';
      if (!global.confirm('当前轮到' + who + '方，确定认输吗？')) return;
      var res = engine.resign();
      setStatus(res.ok ? res.result : res.reason);
      renderAll();
    }

    /**
     * 开始新对局：读贴目输入框、重置引擎与计时器。
     * @returns {void}
     */
    function doStart() {
      var k = parseFloat(komiInput.value);
      if (isNaN(k)) k = 6.5;
      engine = new GoEngine(19, k);
      resetTimer();
      renderAll();
      setStatus('新对局开始：黑先。点棋盘交叉点落子。');
    }

    svg.addEventListener('click', onBoardClick);
    if (btnStart) btnStart.addEventListener('click', doStart);
    if (btnPass) btnPass.addEventListener('click', doPass);
    if (btnUndo) btnUndo.addEventListener('click', doUndo);
    if (btnResign) btnResign.addEventListener('click', doResign);

    drawLabels();
    renderAll();
  }

  /* 导出：浏览器挂到 window.GoEngine（方便调试），Node 里可 require 做单测 */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { GoEngine: GoEngine };
  } else {
    global.GoEngine = GoEngine;
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initUI);
    } else {
      initUI();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
