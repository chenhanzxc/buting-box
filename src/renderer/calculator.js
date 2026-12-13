'use strict';

// Windows 10 风格标准计算器：四则运算、百分比、平方/开方/倒数、内存、键盘输入
(function () {
  const display = document.getElementById('calc-display');
  const exprEl = document.getElementById('calc-expr');
  const keys = document.getElementById('calc-keys');
  const memoryKeys = document.getElementById('memory-keys');
  const memInd = document.getElementById('mem-ind');
  const historyPanel = document.getElementById('history-panel');
  const historyList = document.getElementById('history-list');
  const btnHistory = document.getElementById('btn-history');
  const btnHistoryClose = document.getElementById('btn-history-close');
  const btnHistoryClear = document.getElementById('btn-history-clear');
  if (!display || !exprEl || !keys) return;

  const HISTORY_KEY = 'buting-calc-history';
  const HISTORY_LIMIT = 10;

  let current = '0';
  let previous = null;
  let op = null;
  let waitingForOperand = false;
  let exprText = '';
  let memory = 0;

  const fmt = (n) => {
    if (!isFinite(n)) return '错误';
    const s = String(Number(n.toPrecision(12)));
    return s.length > 16 ? Number(n).toExponential(8) : s;
  };

  function loadHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(arr) ? arr.slice(0, HISTORY_LIMIT) : [];
    } catch (e) { return []; }
  }
  let history = loadHistory();

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_LIMIT))); } catch (e) { /* 存储不可用时仅保留本次会话 */ }
  }

  function pushHistory(expr, result) {
    history.unshift({ expr, result });
    history = history.slice(0, HISTORY_LIMIT);
    saveHistory();
  }

  function renderHistory() {
    if (!historyList) return;
    historyList.innerHTML = '';
    if (!history.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '暂无历史记录';
      historyList.appendChild(empty);
      return;
    }
    history.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'history-item';
      row.dataset.index = index;
      const expr = document.createElement('div');
      expr.className = 'history-expr';
      expr.textContent = item.expr || '—';
      const result = document.createElement('div');
      result.className = 'history-result';
      result.textContent = item.result;
      row.appendChild(expr);
      row.appendChild(result);
      historyList.appendChild(row);
    });
  }

  function toggleHistory(force) {
    if (!historyPanel) return;
    const show = force === undefined ? !historyPanel.classList.contains('open') : force;
    historyPanel.classList.toggle('open', show);
    if (show) renderHistory();
  }

  function render() {
    display.textContent = current;
    exprEl.textContent = exprText;
    display.style.fontSize = current.length > 15 ? '28px' : current.length > 11 ? '36px' : current.length > 8 ? '42px' : '48px';
    if (memInd) memInd.classList.toggle('on', Math.abs(memory) > 1e-12);
  }

  function clearEntry() {
    current = '0';
    waitingForOperand = false;
    render();
  }

  function reset() {
    current = '0'; previous = null; op = null;
    waitingForOperand = false; exprText = ''; render();
  }

  function inputDigit(d) {
    if (current === '错误') reset();
    if (waitingForOperand) {
      current = d === '.' ? '0.' : d;
      waitingForOperand = false;
    } else if (d === '.') {
      if (current.includes('.')) return;
      current += '.';
    } else if (current === '0') {
      current = d;
    } else {
      current += d;
    }
    render();
  }

  function backspace() {
    if (waitingForOperand || current === '错误') return;
    if (current.length <= 1 || (current.length === 2 && current.startsWith('-'))) current = '0';
    else current = current.slice(0, -1);
    render();
  }

  function negate() {
    if (current === '0' || current === '错误') return;
    current = current.startsWith('-') ? current.slice(1) : '-' + current;
    render();
  }

  function percent() {
    const n = parseFloat(current);
    if (isNaN(n)) return;
    // Win10：有运算符时按“前一个数的百分比”处理，例如 50 + 10% = 55
    current = fmt(op && previous !== null && !waitingForOperand ? previous * n / 100 : n / 100);
    render();
  }

  function unary(fn) {
    const n = parseFloat(current);
    if (isNaN(n)) return;
    const r = fn(n);
    current = isFinite(r) ? fmt(r) : '错误';
    waitingForOperand = false;
    render();
  }

  function compute(a, b, operator) {
    switch (operator) {
      case '+': return a + b;
      case '−': case '-': return a - b;
      case '×': case '*': return a * b;
      case '÷': case '/': return b === 0 ? NaN : a / b;
      default: return b;
    }
  }

  function setOperator(next) {
    if (current === '错误') reset();
    if (op && previous !== null && !waitingForOperand) {
      const result = compute(previous, parseFloat(current), op);
      previous = result;
      current = fmt(result);
    } else {
      previous = parseFloat(current);
      if (isNaN(previous)) previous = 0;
    }
    op = next;
    waitingForOperand = true;
    exprText = `${fmt(previous)} ${next}`;
    render();
  }

  function equals() {
    if (!op || previous === null) return;
    const value = waitingForOperand ? previous : parseFloat(current);
    const result = compute(previous, isNaN(value) ? 0 : value, op);
    exprText = `${fmt(previous)} ${op} ${fmt(value)} =`;
    current = isNaN(result) ? '错误' : fmt(result);
    pushHistory(exprText, current);
    previous = null; op = null; waitingForOperand = true;
    render();
  }

  function memoryAction(action) {
    const n = parseFloat(current);
    switch (action) {
      case 'MC': memory = 0; break;
      case 'MR':
        if (Math.abs(memory) > 1e-12) { current = fmt(memory); waitingForOperand = false; }
        break;
      case 'M+': memory += isNaN(n) ? 0 : n; break;
      case 'M−': memory -= isNaN(n) ? 0 : n; break;
      case 'MS': memory = isNaN(n) ? 0 : n; break;
      case 'M∨': break;
      default: return;
    }
    render();
  }

  const ACTIONS = {
    'C': reset, 'CE': clearEntry, '⌫': backspace,
    '±': negate, '%': percent,
    '1/x': () => unary((n) => 1 / n),
    'x²': () => unary((n) => n * n),
    '√x': () => unary((n) => n < 0 ? NaN : Math.sqrt(n)),
    '=': equals
  };
  const OPS = ['+', '−', '×', '÷'];

  keys.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const v = btn.dataset.value;
    if (v === undefined) return;
    if (ACTIONS[v]) return ACTIONS[v]();
    if (OPS.includes(v)) return setOperator(v);
    inputDigit(v);
  });

  if (memoryKeys) {
    memoryKeys.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mem]');
      if (btn) memoryAction(btn.dataset.mem);
    });
  }

  if (btnHistory) btnHistory.addEventListener('click', () => toggleHistory());
  if (btnHistoryClose) btnHistoryClose.addEventListener('click', () => toggleHistory(false));
  if (btnHistoryClear) btnHistoryClear.addEventListener('click', () => {
    history = []; saveHistory(); renderHistory();
  });
  if (historyList) historyList.addEventListener('click', (e) => {
    const row = e.target.closest('.history-item');
    if (!row) return;
    const record = history[Number(row.dataset.index)];
    if (!record) return;
    current = record.result;
    exprText = record.expr || '';
    previous = null; op = null; waitingForOperand = true;
    render();
    toggleHistory(false);
  });

  document.addEventListener('keydown', (e) => {
    if (historyPanel && historyPanel.classList.contains('open')) {
      if (e.key === 'Escape') { e.preventDefault(); toggleHistory(false); }
      return;
    }
    if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const k = e.key;
    if (/^[0-9]$/.test(k)) inputDigit(k);
    else if (k === '.') inputDigit('.');
    else if (k === '+' || k === '-' || k === '*' || k === '/') {
      e.preventDefault(); setOperator({ '+': '+', '-': '−', '*': '×', '/': '÷' }[k]);
    }
    else if (k === 'Enter' || k === '=') { e.preventDefault(); equals(); }
    else if (k === 'Backspace') { e.preventDefault(); backspace(); }
    else if (k === 'Delete') { e.preventDefault(); clearEntry(); }
    else if (k === 'Escape') reset();
    else if (k === '%') percent();
    else if (k === 'r' || k === 'R') unary((n) => 1 / n);
    else if (k === 'q' || k === 'Q') unary((n) => n * n);
    else if (k === 's' || k === 'S') unary((n) => n < 0 ? NaN : Math.sqrt(n));
  });

  // 跟随深浅主题：主窗口切换主题时会广播 theme:set，打开计算器时也会补推一次
  function applyTheme(theme) {
    document.body.classList.toggle('dark', theme === 'dark');
  }
  if (window.box && window.box.onTheme) window.box.onTheme(applyTheme);
  if (window.box && window.box.getTheme) {
    window.box.getTheme().then(applyTheme).catch(function () {});
  }

  render();
})();
