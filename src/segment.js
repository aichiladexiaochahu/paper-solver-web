/* segment.js — 题目切分引擎（浏览器版）
 *
 * 逐条移植自 Python 版 app/pipeline/segment.py，保持行为一致。
 * 两处刻意的改写，都是为了手机浏览器兼容性：
 *   1. 不使用 lookbehind (?<=...)：iOS Safari 16.4 以下不支持，
 *      改为「先全局匹配，再用前一字符手工校验边界」，语义等价。
 *   2. 不使用 dataclass：改用普通对象字面量。
 *
 * 输入 pages: [{index, lines:[{text,left,top,right,bottom,conf}], text}]
 * 输出 {sections, questions, preamble, answer_key_text, answer_zones, restart_pages}
 */

export const TYPE_BY_NAME = {
  single_choice: '单选题', multi_choice: '多选题', blank: '填空题',
  answer: '解答题', essay: '作文/表达题', listening: '听力题',
  reading: '阅读理解题', judge: '判断题', other: '其他',
};

/* ------------------------------------------------------------------ 正则 */
const NUM_PUNCT = '[\\.、．\\)）]';
const RE_Q_NUM = new RegExp('^[\\s|_·\\-*]*?(\\d{1,3})\\s*' + NUM_PUNCT + '\\s*(?![\\d,\\.])');
const RE_SUB_NUM = /^[\s|_·]*[（(]\s*(\d{1,3})\s*[)）]\s*/;
const RE_OPTION_START = /^[\s|_·]*([A-GＡ-Ｇ])\s*[\.、．\)）]\s*/;
/* 选项标记的合法前导字符。Python 版用 lookbehind 实现零宽断言，
   这里改成显式字符集，由 findOptionMarks() 手工校验前一字符。 */
const OPT_BOUNDARY_CHARS = /[\s，,。．\.!！?？;；:：、）\)"'”]/;
const RE_OPTION_ANY = /([A-GＡ-Ｇ])\s*[\.、．\)）]\s*/g;
const RE_SECTION_CN = /^[\s|]*[（(]?\s*([一二三四五六七八九十]+)\s*[)）]?\s*[、．\.]\s*(.{0,40})$/;
const RE_SECTION_PART = /^[\s|]*(第\s*[一二三四五六七八九十百\d]+\s*(?:部分|节|卷|篇))\s*[:：、\.]?\s*(.{0,40})$/;
const RE_SECTION_EN = /^[\s|]*(Part|PART|Section|SECTION)\s+([IVXivx]+|[A-Ca-c]|\d{1,2})\s*[:\.、]?\s*(.{0,50})$/;
const RE_SECTION_ROMAN = /^[\s|]*([IVX]{2,5})\s*[、．\.]\s*(.{0,40})$/;
const RE_BLANK = /_{2,}|＿{2,}|\(\s{2,}\)|（\s{2,}）/;
const RE_ANSWER_HEADER = /参考答案|标准答案|答案解析|答案[:：]|Answer\s*Key|Keys?\b/i;
const RE_PRINTED_ANSWER = /(?:【答案】|答案)\s*[:：]\s*([A-Ga-g√×对错][A-Ga-g√×对错、,，\s]{0,12})/;
const RE_SCORE_NOTE = /[（(]\s*(?:本[大]?[题小]|满分|共|每小题|每题)[^）)]{0,14}\d+\s*分/;
const RE_PAPER_TITLE = /(试卷|模拟卷|期末|期中|月考|联考|调研考|毕业卷|Paper|Exam)/i;
const RE_ANS_KEY_FORM2 = /(\d{1,3})\s*[\.、\)）:：]\s*([A-Ga-g])(?![A-Za-z])/g;

const QTYPE_KEYWORDS = [
  ['listening', ['听力', '听对话', '听下面', 'listening', 'listen to', '录音']],
  ['reading', ['阅读', 'reading', 'read the', '完形填空', 'cloze', '语篇', '短文填空']],
  ['essay', ['作文', '写作', '书面表达', 'writing', 'essay', '翻译', 'translation',
             '改错', '看图写话', '句型转换', '默写']],
  ['judge', ['判断', '对错', 'true or false', '正误', '辨析']],
  ['multi_choice', ['多选', '多项选择', '不定项', '至少有两个']],
  ['blank', ['填空', '补全', '语法填空', '首字母', '单词拼写', '词汇运用']],
  ['single_choice', ['单项选择', '单选', '选择题', '最佳答案', 'multiple choice', '选出一个']],
];

export function looksLikeNewPaper(text, page, zonePage) {
  /* 只在换页后才判定，避免答案册内部的分节小标题（「一、选择题」）误触发 */
  if (page === zonePage) return false;
  if (RE_SCORE_NOTE.test(text)) return true;
  return RE_PAPER_TITLE.test(text) && text.length < 45;
}

export function inferType(text, hasOptions, section = '') {
  const hay = `${section} ${text}`.toLowerCase();
  for (const [t, kws] of QTYPE_KEYWORDS) {
    for (const kw of kws) {
      if (hay.includes(kw.toLowerCase())) {
        if ((t === 'single_choice' || t === 'multi_choice') && !hasOptions) continue;
        return t;
      }
    }
  }
  if (hasOptions) return 'single_choice';
  if (RE_BLANK.test(text)) return 'blank';
  if (['解答', '证明', '计算', '求解', '说明理由', '写出', '画出', '简答'].some(k => text.includes(k))) return 'answer';
  return 'other';
}

/* ------------------------------------------------------------------ 行模型 */
export function toLines(pages) {
  const out = [];
  for (const pg of pages) {
    const idx = Number(pg.index || 0);
    const raw = pg.lines || [];
    if (raw.length) {
      for (const l of raw) {
        const t = (l.text || '').trim();
        if (!t) continue;
        const left = Math.round(l.left ?? l.x ?? 0);
        const top = Math.round(l.top ?? l.y ?? 0);
        const right = Math.round(l.right ?? (left + Math.round(l.w || 0)));
        const bottom = Math.round(l.bottom ?? (top + Math.round(l.h || 0)));
        out.push({ text: t, page: idx, x: left, y: top,
                   w: Math.max(0, right - left), h: Math.max(0, bottom - top),
                   conf: Number(l.conf ?? -1) });
      }
    } else {
      (pg.text || '').split('\n').forEach((t, i) => {
        t = t.trim();
        if (t) out.push({ text: t, page: idx, x: 0, y: i * 30, w: 0, h: 26, conf: -1 });
      });
    }
  }
  return out;
}

/* 双栗检测：40-bin 直方图找中部空白带，按「先左栗后右栗」重排 */
export function splitColumns(lines, pageWidth) {
  const byYX = (a, b) => (a.y - b.y) || (a.x - b.x);
  if (pageWidth <= 0 || lines.length < 24) return [...lines].sort(byYX);
  const ls = [...lines].sort(byYX);
  const centers = ls.filter(l => l.w > 0).map(l => l.x + l.w / 2);
  if (centers.length < 24) return ls;

  const bins = 40;
  const hist = new Array(bins).fill(0);
  for (const c of centers) hist[Math.min(bins - 1, Math.max(0, Math.floor(c / pageWidth * bins)))]++;

  const lo = Math.floor(bins * 0.36), hi = Math.floor(bins * 0.64);
  let bestRun = 0, run = 0, runStart = 0, bestStart = 0;
  for (let b = lo; b <= hi; b++) {
    if (hist[b] === 0) {
      if (run === 0) runStart = b;
      run++;
      if (run > bestRun) { bestRun = run; bestStart = runStart; }
    } else run = 0;
  }
  if (bestRun < 2) return ls;

  const splitX = (bestStart + bestRun / 2) / bins * pageWidth;
  const full = new Set(), left = [], right = [];
  ls.forEach((l, i) => {
    if (l.w > pageWidth * 0.6) full.add(i);
    else if (l.x + l.w / 2 < splitX) left.push(l);
    else right.push(l);
  });
  const fullLines = ls.filter((_, i) => full.has(i));
  if (left.length < 0.22 * ls.length || right.length < 0.22 * ls.length) return ls;
  return [...left.concat(fullLines).sort(byYX), ...right.sort(byYX)];
}

export function parseSectionTitle(text) {
  const t = text.trim();
  if (!t || t.length > 60) return null;
  let m = RE_SECTION_PART.exec(t);
  if (m) return `${m[1]} ${m[2]}`.trim();
  m = RE_SECTION_EN.exec(t);
  if (m) return `${m[1]} ${m[2]} ${m[3]}`.trim();
  m = RE_SECTION_ROMAN.exec(t);
  if (m) return `${m[1]}. ${m[2]}`.trim();
  m = RE_SECTION_CN.exec(t);
  if (m && m[2].trim()) return `${m[1]}、${m[2].trim()}`;
  return null;
}

function normKey(k) {
  const c = k.charCodeAt(0);
  if (c >= 0xFF21 && c <= 0xFF27) return String.fromCharCode(65 + (c - 0xFF21)); // Ａ-Ｇ
  return k.toUpperCase();
}

/* 全局找选项标记，手工校验前导边界（替代 Python 的 lookbehind）。
   返回 [{pos:字母位置, key, end:标记结束位置}] */
function findOptionMarks(t, requireBoundary = true) {
  const out = [];
  RE_OPTION_ANY.lastIndex = 0;
  let m;
  while ((m = RE_OPTION_ANY.exec(t)) !== null) {
    const pos = m.index;                       // group1 在匹配最前，index 即字母位置
    if (!requireBoundary || pos === 0 || OPT_BOUNDARY_CHARS.test(t[pos - 1])) {
      out.push({ pos, key: normKey(m[1]), end: pos + m[0].length });
    }
    if (RE_OPTION_ANY.lastIndex === pos) RE_OPTION_ANY.lastIndex++;
  }
  return out;
}

/* 贪心递增子序列选标记点：OCR 吃掉空格后 "A.A notebook.B.A pen." 里有多个 A，
   只有按 A→B→C→D 顺序各取第一个才能还原正确选项 */
export function parseOptions(text, requireBoundary = true) {
  const t = text.trim();
  if (!t) return [[], t];
  const cands = findOptionMarks(t, requireBoundary);
  if (cands.length < 2) return [[], t];

  const sel = [];
  let cursor = -1;
  for (const target of 'ABCDEFG') {
    const hit = cands.find(c => c.key === target && c.pos > cursor);
    if (!hit) break;
    sel.push(hit);
    cursor = hit.pos;
  }
  if (sel.length < 2) return [[], t];

  const opts = [];
  for (let i = 0; i < sel.length; i++) {
    const { pos } = sel[i];
    const end = i + 1 < sel.length ? sel[i + 1].pos : t.length;
    let seg = pos;
    const mm = /^[A-GＡ-Ｇ]\s*[\.、．\)）]\s*/.exec(t.slice(seg));
    if (mm) seg += mm[0].length;
    const body = t.slice(seg, end).replace(/[ \t]{2,}/g, ' ').replace(/^[\s　,，;；]+|[\s　,，;；]+$/g, '');
    if (body.length > 200) return [[], t];      // 太长说明多半误判，放弃
    opts.push({ key: sel[i].key, text: body });
  }
  return [opts, t.slice(0, sel[0].pos).trim()];
}

/* 兜底：OCR 把选项连写成 "A.2B.3C.4D.8"。不要求前导边界，
   但要求每段 ≤60 字符，且允许跳过漏识的字母 */
export function parseOptionsCompact(text) {
  const t = text.trim();
  if (!t) return [[], t];
  const marks = findOptionMarks(t, false);
  if (marks.length < 2) return [[], t];
  const sel = [];
  let cursor = -1;
  for (const target of 'ABCDEFG') {
    const hit = marks.find(c => c.key === target && c.pos > cursor);
    if (!hit) continue;                          // 与 parseOptions 不同：跳过而非中断
    sel.push(hit);
    cursor = hit.pos;
  }
  if (sel.length < 2) return [[], t];
  const opts = [];
  for (let i = 0; i < sel.length; i++) {
    const pos = sel[i].pos;
    const end = i + 1 < sel.length ? sel[i + 1].pos : t.length;
    const seg = '.、．)）'.includes(t[pos + 1] || '') ? pos + 2 : pos + 1;
    const body = t.slice(seg, end).replace(/^[\s　,，;；]+|[\s　,，;；]+$/g, '');
    if (!body || body.length > 60) return [[], t];
    opts.push({ key: sel[i].key, text: body });
  }
  return [opts, t.slice(0, sel[0].pos).trim()];
}

function nextIsOption(lines, i) {
  for (let j = i; j < Math.min(i + 3, lines.length); j++) {
    const t = lines[j].text.trim();
    if (!t) continue;
    if (RE_OPTION_START.test(t) || findOptionMarks(t).length >= 2) return true;
    return false;
  }
  return false;
}

function makeQuestion(o = {}) {
  return Object.assign({
    number: '', seq: 0, group: 0, parent_number: '', section: '', qtype: 'other',
    stem: '', options: [], passage: '', page: 0, pages: [], bbox: null, crop: '',
    answer: '', answer_source: '', explanation: '', evidence: [], transcript: '',
    confidence: 0, needs_llm: true, lines: [], note: '',
  }, o);
}

function finalize(q) {
  const bodyLines = [], optLines = [];
  for (const l of q.lines) {
    const t = l.text.trim();
    if (!t) continue;
    if (RE_OPTION_START.test(t) || findOptionMarks(t).length >= 2) optLines.push(t);
    else bodyLines.push(t);
  }

  const stemParts = [...bodyLines];
  let opts = [];
  if (optLines.length) {
    const [o, leftover] = parseOptions(optLines.join('  '));
    if (o.length) {
      opts = o;
      const lo = leftover.trim();
      if (lo && (!stemParts.length || lo !== stemParts[stemParts.length - 1])) stemParts.push(lo);
    } else {
      stemParts.push(...optLines);               // 解析失败原样保留，不丢内容
    }
  }

  let stem = stemParts.filter(Boolean).join('\n').trim() || (q.stem || '').trim();

  /* 去掉首行残留的题号 */
  if (stem && q.number) {
    const parts = stem.split('\n');
    if (q.number.startsWith('(')) {
      parts[0] = parts[0].replace(RE_SUB_NUM, '').trim();
    } else {
      const esc = q.number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp('^[\\s|_·\\-*]*?' + esc + '\\s*' + NUM_PUNCT + '\\s*');
      const m = re.exec(parts[0]);
      if (m) parts[0] = parts[0].slice(m[0].length).trim();
    }
    stem = parts.filter(Boolean).join('\n').trim();
  }

  if (!opts.length && stem) {                    // 情况 c：题干内嵌完整选项
    const [o2, rest] = parseOptions(stem.replace(/\n/g, '  '));
    if (o2.length >= 2) { opts = o2; stem = rest.trim(); }
  } else if (opts.length && opts[0].key !== 'A' && stem) {
    // 情况 c 变体：只认出 B、C，A 被甩在题干行尾 → 合并重解
    const [merged, rest] = parseOptions(
      stem.replace(/\n/g, '  ') + '  ' + opts.map(o => `${o.key}. ${o.text}`).join('  '));
    if (merged.length && merged[0].key === 'A' && merged.length >= opts.length) {
      opts = merged;
      stem = rest.trim() || stem;
    }
  }

  if (!opts.length && optLines.length) {         // 情况 d：连写选项兜底
    const [co, crest] = parseOptionsCompact(optLines.join(' '));
    if (co.length >= 2) {
      opts = co;
      if (crest) stem = (stem + '\n' + crest).trim();
    }
  }

  q.options = opts;
  q.stem = stem.replace(/\n{3,}/g, '\n\n').trim();

  const pm = RE_PRINTED_ANSWER.exec(q.stem);
  if (pm) { q.answer = pm[1].trim().toUpperCase(); q.answer_source = 'printed'; }

  q.qtype = inferType(q.stem + ' ' + (q.section || ''), !!q.options.length, q.section);
  if (q.qtype === 'other' && q.options.length) q.qtype = 'single_choice';
  if (!q.answer) q.needs_llm = q.qtype !== 'essay';

  const confs = q.lines.map(l => l.conf).filter(c => c >= 0);
  if (confs.length) {
    /* 对应 Python: round(mean/100.0, 3) —— 必须先除 100 再保留三位小数，
       写成 Math.round(mean)/1000 会把 conf=100 算成 0.1 */
    const v = confs.reduce((a, b) => a + b, 0) / confs.length / 100;
    q.confidence = Math.round(v * 1000) / 1000;
  } else q.confidence = 0;
  q.pages = [...new Set(q.lines.map(l => l.page))].sort((a, b) => a - b);
  if (!q.pages.length) q.pages = [q.page];
  q.page = q.pages[0];
}

function computeBBox(q) {
  let ls = q.lines.filter(l => l.w > 0 && l.page === q.page);
  if (!ls.length) {
    ls = q.lines.filter(l => l.w > 0);
    if (ls.length) {
      q.page = ls[0].page;
      q.pages = [...new Set(ls.map(l => l.page))].sort((a, b) => a - b);
    }
  }
  if (!ls.length) { q.bbox = null; return; }
  const pad = 10;
  q.bbox = [
    Math.max(0, Math.min(...ls.map(l => l.x)) - pad),
    Math.max(0, Math.min(...ls.map(l => l.y)) - pad),
    Math.round(Math.max(...ls.map(l => l.x + l.w)) + pad),
    Math.round(Math.max(...ls.map(l => l.y + l.h)) + pad),
  ];
}

/* ------------------------------------------------------------------ 主流程 */
export function segmentPages(pages, pageSizes = {}) {
  const all = toLines(pages);
  if (!all.length) {
    return { sections: [], questions: [], preamble: '', answer_key_text: '',
             answer_zones: {}, restarts: [], restart_pages: [] };
  }

  const ordered = [];
  for (const pg of [...new Set(all.map(l => l.page))].sort((a, b) => a - b)) {
    const pl = all.filter(l => l.page === pg);
    ordered.push(...splitColumns(pl, (pageSizes[pg] || [0, 0])[0]));
  }

  const sections = [], questions = [], titleLines = [], answerLines = [];
  let pendingMaterial = [];
  let inAnswerZone = false;
  let cur = null, curSection = '', expected = 1, subExpected = 1, seq = 0;
  const restarts = [];
  let zonePage = 0, lastQPage = 0;

  const flush = () => { if (cur !== null) { finalize(cur); questions.push(cur); cur = null; } };
  /* 题号序列分组：已发生的重起「页数」。同一页可能触发两次重起
     （退出上一份卷子的答案区 + 本卷题号从 1 重新开始），必须按页去重，
     否则题目落到 g=2 而答案区落到 g=1，本卷答案永远回填不上。 */
  const grp = page => [...new Set(restarts.map(r => r[0]))].filter(p => p <= page).length;

  let i = 0;
  while (i < ordered.length) {
    const ln = ordered[i];
    const txt = ln.text.trim();
    i++;
    if (!txt) continue;

    /* ---- 答案区（可在换页后遇到新卷子时退出，避免吞掉后续内容） */
    if (inAnswerZone) {
      if (!looksLikeNewPaper(txt, ln.page, zonePage)) { answerLines.push([ln.page, txt]); continue; }
      inAnswerZone = false;
      restarts.push([ln.page, '参考答案区之后']);
    }
    if (RE_ANSWER_HEADER.test(txt) && txt.length < 40) {
      inAnswerZone = true;
      zonePage = ln.page;
      flush();
      answerLines.push([ln.page, txt]);
      continue;
    }

    /* ---- 大题标题 */
    const sec = parseSectionTitle(txt);
    if (sec && !RE_Q_NUM.test(txt)) {
      flush();
      curSection = sec;
      subExpected = 1;
      pendingMaterial = [];
      sections.push({ title: sec, page: ln.page, qtype: inferType(sec, false, sec), question_numbers: [] });
      continue;
    }

    /* ---- 小题号 (1)(2) */
    const mSub = RE_SUB_NUM.exec(txt);
    if (mSub && questions.length) {
      const v = parseInt(mSub[1], 10);
      const body = txt.slice(mSub[0].length).trim();
      if ((v === subExpected || v === subExpected + 1) && (body.length >= 2 || nextIsOption(ordered, i))) {
        flush();
        let parent = null;
        for (let k = questions.length - 1; k >= 0; k--) {
          const qq = questions[k];
          if (/^\d+$/.test(qq.number) && !qq.parent_number) { parent = qq; break; }
        }
        seq++;
        const q = makeQuestion({ number: `(${v})`, seq, section: curSection, page: ln.page,
                                 group: grp(ln.page), parent_number: parent ? parent.number : '',
                                 lines: [ln], stem: body });
        if (parent && parent.stem && !parent.options.length) q.passage = parent.stem.slice(0, 6000);
        cur = q;
        subExpected = v + 1;
        continue;
      }
    }

    /* ---- 大题号 1. 2. 3. */
    const m = RE_Q_NUM.exec(txt);
    if (m) {
      const v = parseInt(m[1], 10);
      const body = txt.slice(m[0].length).trim();
      let accept = false, restart = false;
      if (v === expected && (body.length >= 1 || nextIsOption(ordered, i))) accept = true;
      else if (v === expected + 1 && body.length >= 4) accept = true;   // 漏识一个题号，容错续上
      else if (v === 1 && expected > 3 && body.length >= 2 && ln.page !== lastQPage) {
        /* 题号重起：换页后又从 1 开始（合订本 / 一次传多份卷子 / 答案区后接新卷）。
           不认它会导致整段题目被静默丢弃。 */
        accept = true; restart = true;
      }
      if (accept) {
        flush();
        if (restart) restarts.push([ln.page, curSection]);
        seq++;
        lastQPage = ln.page;
        const q = makeQuestion({ number: String(v), seq, section: curSection, page: ln.page,
                                 group: grp(ln.page), lines: [ln], stem: body });
        if (pendingMaterial.length) {
          q.passage = pendingMaterial.map(l => l.text).join('\n').slice(0, 6000);
          pendingMaterial = [];
        }
        if (restart) q.note = '题号在本页重新从 1 开始（可能是合订本或多份卷子一起上传）';
        cur = q;
        expected = v + 1;
        subExpected = 1;
        continue;
      }
    }

    /* ---- 普通内容行 */
    if (cur === null) {
      if (sections.length) pendingMaterial.push(ln);
      else if (titleLines.length < 60) titleLines.push(txt);
      continue;
    }
    cur.lines.push(ln);
  }
  flush();

  for (const q of questions) computeBBox(q);
  for (const s of sections) {
    s.question_numbers = questions.filter(q => q.section === s.title).map(q => q.number);
    const pgs = questions.filter(q => q.section === s.title && q.page).map(q => q.page);
    if (s.question_numbers.length && pgs.length) s.page = Math.min(...pgs);
  }

  /* 答案区按题号序列分组拆开，避免 A 卷答案回填到 B 卷同题号上 */
  const restartPages = [...new Set(restarts.map(r => r[0]))].sort((a, b) => a - b);
  const zones = {};
  for (const [pg, t] of answerLines) {
    const g = restartPages.filter(rp => rp <= pg).length;
    (zones[g] = zones[g] || []).push(t);
  }
  const answerZones = {};
  for (const g of Object.keys(zones).map(Number).sort((a, b) => a - b)) {
    answerZones[String(g)] = zones[g].join('\n').trim();
  }

  return {
    sections, questions,
    preamble: titleLines.join('\n').trim(),
    answer_key_text: answerLines.map(([, t]) => t).join('\n').trim(),
    answer_zones: answerZones,
    restarts: restarts.map(([p, s]) => ({ page: p, after_section: s })),
    restart_pages: restartPages,
  };
}

/* ------------------------------------------------------------------ 答案册 */
export function parseAnswerKey(text) {
  const ans = {};
  if (!text) return ans;
  const rawLines = text.split('\n').map(l => l.trim()).filter(Boolean);
  let started = false;
  rawLines.forEach((lnRaw, idx) => {
    let ln = lnRaw;
    if (RE_ANSWER_HEADER.test(ln)) {
      started = true;
      ln = ln.replace(RE_ANSWER_HEADER, '').replace(/^[\s:：、-]+|[\s:：、-]+$/g, '');
    }
    if (!started || !ln) return;
    const s = ln.replace(/—/g, '-').replace(/～/g, '-').replace(/~/g, '-').replace(/–/g, '-');

    /* 形态 1：1-5 ABCDA / 1-5 B A C B C / 1~5：B,A,C */
    const re1 = /(\d{1,3})\s*-\s*(\d{1,3})\s*[:：]?\s*((?:[A-Ga-g][\s,，、;；]*){2,40})/g;
    let m;
    while ((m = re1.exec(s)) !== null) {
      const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
      const letters = m[3].replace(/[^A-Ga-g]/g, '').toUpperCase();
      if (letters && b - a + 1 === letters.length) {
        [...letters].forEach((ch, k) => { ans[String(a + k)] = ch; });
      }
      if (re1.lastIndex === m.index) re1.lastIndex++;
    }

    /* 形态 2：1.A  2、B  3)C —— Python 版用 (?<![\d.]) 防止 "2026.A" 误判，
       这里改成手工校验前一字符，语义等价且兼容旧 Safari */
    RE_ANS_KEY_FORM2.lastIndex = 0;
    while ((m = RE_ANS_KEY_FORM2.exec(s)) !== null) {
      const prev = m.index > 0 ? s[m.index - 1] : '';
      if (!/[\d.]/.test(prev)) {
        if (ans[m[1]] === undefined) ans[m[1]] = m[2].toUpperCase();
      }
      if (RE_ANS_KEY_FORM2.lastIndex === m.index) RE_ANS_KEY_FORM2.lastIndex++;
    }

    /* 形态 3：两行对照 "1 2 3 4 5" / "A B C D A" */
    const toks = s.split(/\s+/).filter(Boolean);
    if (toks.length >= 3 && toks.every(t => /^\d{1,3}$/.test(t)) && idx + 1 < rawLines.length) {
      const vals = rawLines[idx + 1].split(/\s+/).filter(Boolean);
      if (vals.length === toks.length && vals.every(v => /^[A-Ga-g]$/.test(v))) {
        toks.forEach((n, k) => { ans[n] = vals[k].toUpperCase(); });
      }
    }
  });
  return ans;
}

/* 供外部复用的题型中文名 */
export function typeName(q) {
  return TYPE_BY_NAME[q.qtype] || q.qtype;
}
