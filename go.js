(function (global) {
  'use strict';

  var SIZE = 19;
  var LETTERS = 'ABCDEFGHJKLMNOPQRST';
  var DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  /** 围棋规则引擎：落子、提子、打劫、禁入点、停一手、悔棋、认输、数子。 */
  function GoEngine(size, komi) {
    this.size = size || SIZE;
    this.komi = (komi === undefined || komi === null || isNaN(komi)) ? 6.5 : Number(komi);
    this.reset();
  }

  /** 重置盘面与计数（保留 size 和 komi）。 */
  GoEngine.prototype.reset = function () {
    this.board = new Uint8Array(this.size * this.size);
    this.turn = 1;
    this.captures = { 1: 0, 2: 0 };
    this.history = [];
    this.ko = -1;
    this.passes = 0;
    this.over = false;
    this.result = null;
    this.last = null;
  };

  /** (x,y) 转线性下标。 */
  GoEngine.prototype.idx = function (x, y) {
    return y * this.size + x;
  };

  /** 读 (x,y) 颜色：0 空 / 1 黑 / 2 白 / -1 越界。 */
  GoEngine.prototype.get = function (x, y) {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return -1;
    return this.board[this.idx(x, y)];
  };

  /** 求 (x,y) 同色棋块的点与气。 */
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

  /** 状态快照（悔棋用）。 */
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

  /** 用快照恢复状态。 */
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

  /** 复制局面（AI 模拟用）。 */
  GoEngine.prototype.clone = function () {
    var e = new GoEngine(this.size, this.komi);
    e.board = this.board.slice();
    e.turn = this.turn;
    e.captures = { 1: this.captures[1], 2: this.captures[2] };
    e.history = [];
    e.ko = this.ko;
    e.passes = this.passes;
    e.over = this.over;
    e.result = this.result;
    e.last = this.last ? { x: this.last.x, y: this.last.y } : null;
    return e;
  };

  /** 落子；返回 {ok, reason?, captured?}。 */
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

    var own = this.group(board, x, y, color);
    if (own.liberties.size === 0) return { ok: false, reason: '禁入点：下这里会被提光（自杀）' };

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

  /** 停一手；连续两次停一手终局并数子。 */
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

  /** 悔棋一步；无棋可悔返回 null。 */
  GoEngine.prototype.undo = function () {
    var h = this.history.pop();
    if (!h) return null;
    this._restore(h.snapshot);
    return h;
  };

  /** 认输；可指定颜色，默认当前手方。 */
  GoEngine.prototype.resign = function (color) {
    if (this.over) return { ok: false, reason: '对局已结束' };
    var c = (color === 1 || color === 2) ? color : this.turn;
    var loser = c === 1 ? '黑' : '白';
    var winner = c === 1 ? '白' : '黑';
    this.over = true;
    this.result = loser + '方认输，' + winner + '方胜';
    return { ok: true, result: this.result };
  };

  /** 数子法计分：活子 + 围空，白方加贴目。 */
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

  /** 坐标显示名，如 (3,3) -> D16。 */
  GoEngine.prototype.coordName = function (x, y) {
    return LETTERS[x] + (this.size - y);
  };

  /** 启发式 AI：给每个合法点打分取最高（提子、救棋、防送吃、打吃、真眼、布局等）。 */
  function chooseAIMove(engine, opts) {
    opts = opts || {};
    var noise = opts.noise || 0;
    var size = engine.size;
    var color = engine.turn;
    var opp = 3 - color;
    var center = (size - 1) / 2;
    var opening = engine.history.length < 12;
    var starLine = size >= 13 ? 3 : 2;
    var DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
    var scored = [];

    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        if (engine.get(x, y) !== 0) continue;
        if (engine.ko === engine.idx(x, y)) continue;

        var sim = engine.clone();
        var res = sim.play(x, y);
        if (!res.ok) continue;

        var score = res.captured.length * 35;
        var d, q, nx, ny;

        // 救自己只剩一口气的相邻棋块（同一块只算一次）
        var seenOwn = {};
        for (d = 0; d < 4; d++) {
          nx = x + DIRS[d][0];
          ny = y + DIRS[d][1];
          if (engine.get(nx, ny) === color) {
            var g = engine.group(engine.board, nx, ny, color);
            if (g.liberties.size === 1 && !seenOwn[g.points[0]]) {
              seenOwn[g.points[0]] = 1;
              score += g.points.length * 25 + 15;
            }
          }
        }

        // 落子后自己的气
        var own = sim.group(sim.board, x, y, color);
        var libs = own.liberties.size;
        score += Math.min(libs, 6) * 2.5;

        // 送吃：自己只剩一口气且没提子；再模拟对手提掉，确认是否真的会被吃
        if (libs === 1 && res.captured.length === 0) {
          score -= 20 + own.points.length * 10;
          var only = null;
          own.liberties.forEach(function (li) { only = li; });
          if (only !== null) {
            var lx = only % size, ly = Math.floor(only / size);
            var reply = sim.clone();
            var rr = reply.play(lx, ly);
            if (rr.ok && rr.captured.length > 0) {
              score -= own.points.length * 20 + 20;
            }
          }
        }

        // 周围棋子统计：棋盘外算自家墙（为了判断角落真眼）
        var ownAround = 0, ownN = 0, oppN = 0;
        for (d = 0; d < 4; d++) {
          var v = engine.get(x + DIRS[d][0], y + DIRS[d][1]);
          if (v === -1) ownAround++;
          else if (v === color) { ownAround++; ownN++; }
          else if (v === opp) oppN++;
        }
        var contact = ownN + oppN;

        // 不填自己的真眼
        if (ownAround === 4) {
          var diagSafe = 0;
          for (q = 0; q < 4; q++) {
            var dv = engine.get(x + DIAG[q][0], y + DIAG[q][1]);
            if (dv === -1 || dv === color) diagSafe++;
          }
          if (diagSafe >= 3) score -= 80;
          else score -= 5;
        } else if (ownAround >= 3) {
          score -= 6;
        }
        if (oppN >= 3 && ownN === 0) score -= 8;

        // 打吃对方（落子后对方相邻棋块只剩 1 气）
        var seenOpp = {};
        for (d = 0; d < 4; d++) {
          nx = x + DIRS[d][0];
          ny = y + DIRS[d][1];
          if (sim.get(nx, ny) === opp) {
            var og = sim.group(sim.board, nx, ny, opp);
            if (og.liberties.size === 1 && !seenOpp[og.points[0]]) {
              seenOpp[og.points[0]] = 1;
              score += og.points.length * 2 + 2;
            }
          }
        }

        // 接触与边线
        score += contact * (opening ? 1 : 2);

        var edge = Math.min(x, y, size - 1 - x, size - 1 - y);
        if (edge === 0) score -= 12;
        else if (edge === 1) score -= 4;
        else if (edge === 2) score += 1;
        else if (edge === 3) score += 3;

        // 开局偏好星位
        if (opening) {
          var onStarX = (x === starLine || x === size - 1 - starLine ||
            (size % 2 === 1 && x === Math.floor(center)));
          var onStarY = (y === starLine || y === size - 1 - starLine ||
            (size % 2 === 1 && y === Math.floor(center)));
          if (onStarX && onStarY) score += 6;
        }

        if (noise > 0) score += Math.random() * noise;
        scored.push({ x: x, y: y, score: score });
      }
    }

    scored.sort(function (a, b) { return b.score - a.score; });
    var top = scored.slice(0, 5);
    if (!scored.length || scored[0].score <= -15) {
      return { pass: true, candidates: top };
    }
    return { pass: false, x: scored[0].x, y: scored[0].y, candidates: top };
  }

  /** 秒数 -> mm:ss。 */
  function fmtTime(sec) {
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /** 初始化页面：绑定棋盘点击、按钮、AI 和状态显示。 */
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
    var modeSelect = document.getElementById('mode');
    var strengthSelect = document.getElementById('strength');
    var aiMoveEl = document.getElementById('ai-move');
    var aiCandEl = document.getElementById('ai-candidates');
    var btnStart = document.getElementById('btn-start');
    var btnPass = document.getElementById('btn-pass');
    var btnUndo = document.getElementById('btn-undo');
    var btnResign = document.getElementById('btn-resign');
    var ns = 'http://www.w3.org/2000/svg';

    var engine = new GoEngine(19, 6.5);
    var timer = { seconds: 0, handle: null };
    var aiSeq = 0;

    /** 当前是否人机对弈模式。 */
    function isAIMode() {
      return !!(modeSelect && modeSelect.value === 'ai');
    }

    /** 画棋盘四周的列字母与行号。 */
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

    /** 按当前盘面重画棋子与最后一手标记。 */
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

    /** 重建走子记录列表。 */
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

    /** 更新对局信息：手数、用时、轮到谁、提子数。 */
    function updateInfo() {
      infoMoves.textContent = String(engine.history.length);
      infoTime.textContent = fmtTime(timer.seconds);
      if (engine.over) {
        infoTurn.textContent = '—';
      } else if (isAIMode()) {
        infoTurn.textContent = engine.turn === 1 ? '黑棋（你）' : '白棋（AI）';
      } else {
        infoTurn.textContent = engine.turn === 1 ? '黑棋' : '白棋';
      }
      infoCaptures.textContent = '黑 ' + engine.captures[1] + ' · 白 ' + engine.captures[2];
    }

    /** 刷新棋子、记录和面板信息。 */
    function renderAll() {
      renderStones();
      renderMoves();
      updateInfo();
    }

    /** 状态条显示一句话。 */
    function setStatus(text) {
      if (statusEl) statusEl.textContent = text;
    }

    /** 启动计时器（只启动一次）。 */
    function startTimer() {
      if (timer.handle) return;
      timer.handle = setInterval(function () {
        if (engine.over) return;
        timer.seconds += 1;
        updateInfo();
      }, 1000);
    }

    /** 重置计时器并刷新显示。 */
    function resetTimer() {
      if (timer.handle) { clearInterval(timer.handle); timer.handle = null; }
      timer.seconds = 0;
      updateInfo();
    }

    /** 棋盘点击：把屏幕坐标换算成最近的交叉点再落子。 */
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

    /** 落一手并刷新界面；人机模式下接着让 AI 应手。 */
    function makeMove(x, y) {
      if (isAIMode() && engine.turn === 2) { setStatus('轮到 AI 落子，请稍等。'); return; }
      var color = engine.turn;
      var res = engine.play(x, y);
      if (!res.ok) { setStatus(res.reason); return; }
      startTimer();
      var msg = (color === 1 ? '黑' : '白') + ' ' + engine.coordName(x, y) + ' 落子';
      if (res.captured.length) msg += '，提 ' + res.captured.length + ' 子';
      if (engine.over) msg = '';
      setStatus(msg + (engine.over ? '' : '。轮到' + (engine.turn === 1 ? '黑' : '白') + '方。'));
      renderAll();
      if (isAIMode()) scheduleAI();
    }

    /** 延迟一会儿让 AI 落子。 */
    function scheduleAI() {
      if (!isAIMode() || engine.over || engine.turn !== 2) return;
      var seq = ++aiSeq;
      setStatus('AI 思考中…');
      global.setTimeout(function () {
        if (seq !== aiSeq) return;
        if (engine.over || engine.turn !== 2 || !isAIMode()) return;
        var strength = strengthSelect ? strengthSelect.value : 'normal';
        var noise = strength === 'easy' ? 10 : 3;
        var pick = chooseAIMove(engine, { noise: noise });
        if (pick.pass) {
          engine.pass();
          setStatus(engine.over ? engine.result : 'AI 停一手。轮到黑方（你）。');
          renderAll();
          return;
        }
        var r = engine.play(pick.x, pick.y);
        if (!r.ok) { engine.pass(); setStatus('AI 无处可下，停一手。'); renderAll(); return; }
        var cd = engine.coordName(pick.x, pick.y);
        if (aiMoveEl) aiMoveEl.textContent = cd;
        if (aiCandEl) {
          aiCandEl.textContent = pick.candidates.map(function (c) {
            return engine.coordName(c.x, c.y) + '（' + c.score.toFixed(1) + '）';
          }).join('、');
        }
        setStatus('AI 白 ' + cd + ' 落子' + (r.captured.length ? '，提 ' + r.captured.length + ' 子' : '') +
          (engine.over ? '' : '。轮到黑方（你）。'));
        renderAll();
      }, 350);
    }

    /** 当前手方停一手；双停后显示数子结果。 */
    function doPass() {
      if (isAIMode() && engine.turn === 2) { setStatus('轮到 AI 落子，请稍等。'); return; }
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
      if (isAIMode()) scheduleAI();
    }

    /** 悔棋；人机模式下连悔两手回到自己下。 */
    function doUndo() {
      aiSeq++;
      var h = engine.undo();
      if (!h) { setStatus('没有可以悔的棋了。'); return; }
      if (isAIMode()) {
        while (engine.turn !== 1 && engine.history.length) {
          var extra = engine.undo();
          if (!extra) break;
        }
      }
      setStatus('已悔棋。轮到' + (engine.turn === 1 ? '黑方（你）' : (isAIMode() ? '白方（AI）' : '白方')) + '。');
      renderAll();
    }

    /** 认输（人机模式下由你认输）。 */
    function doResign() {
      if (engine.over) { setStatus('对局已经结束了，点「开始对局」开新局。'); return; }
      var whoColor = isAIMode() ? 1 : engine.turn;
      var who = whoColor === 1 ? '黑' : '白';
      if (!global.confirm('确定由' + who + '方认输吗？')) return;
      aiSeq++;
      var res = engine.resign(whoColor);
      setStatus(res.ok ? res.result : res.reason);
      renderAll();
    }

    /** 开始新对局（按当前贴目与模式）。 */
    function doStart() {
      aiSeq++;
      var k = parseFloat(komiInput.value);
      if (isNaN(k)) k = 6.5;
      engine = new GoEngine(19, k);
      resetTimer();
      if (aiMoveEl) aiMoveEl.textContent = '—';
      if (aiCandEl) aiCandEl.textContent = '—';
      renderAll();
      setStatus(isAIMode()
        ? '新对局开始：你执黑先下，AI 执白。点棋盘交叉点落子。'
        : '新对局开始：黑先。点棋盘交叉点落子。');
    }

    svg.addEventListener('click', onBoardClick);
    if (btnStart) btnStart.addEventListener('click', doStart);
    if (btnPass) btnPass.addEventListener('click', doPass);
    if (btnUndo) btnUndo.addEventListener('click', doUndo);
    if (btnResign) btnResign.addEventListener('click', doResign);
    if (modeSelect) modeSelect.addEventListener('change', doStart);

    drawLabels();
    renderAll();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { GoEngine: GoEngine, chooseAIMove: chooseAIMove };
  } else {
    global.GoEngine = GoEngine;
    global.chooseAIMove = chooseAIMove;
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initUI);
    } else {
      initUI();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
